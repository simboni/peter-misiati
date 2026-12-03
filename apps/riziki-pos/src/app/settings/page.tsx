import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import Link from "next/link";
import { currentUser, requireOwner, grantedTo, PERMISSIONS } from "@/lib/auth";
import {
  listUsers,
  usersOnDemoPin,
  createUser,
  setPermissions,
  changePin,
  setActive,
  setRole,
  getSetting,
  setSetting,
  UserError,
} from "@/lib/users";
import { formatDateTime, formatKes, toCents, fromCents, businessDate } from "@/lib/units";
import { buildStamp } from "@/lib/build-stamp";
import { oversellPolicy, setOversellPolicy } from "@/lib/borrowing";
import { discountNeedsPin, setDiscountNeedsPin } from "@/lib/discounting";
import { booksStart } from "@/lib/reports";
import { get } from "@/lib/db";
import {
  Alert,
  Button,
  Card,
  Chip,
  Field,
  PageTitle,
  SectionLabel,
  inputClass,
} from "@/components/ui";

export const dynamic = "force-dynamic";

async function guard(): Promise<number> {
  const owner = await requireOwner();
  return owner.id;
}

async function addAttendant(formData: FormData): Promise<void> {
  "use server";
  const by = await guard();
  try {
    createUser({
      name: String(formData.get("name") ?? ""),
      pin: String(formData.get("pin") ?? ""),
      role: formData.get("role") === "owner" ? "owner" : "staff",
      byUserId: by,
    });
  } catch (e) {
    redirectWith(e);
  }
  revalidatePath("/settings");
}

async function updatePin(formData: FormData): Promise<void> {
  "use server";
  const by = await guard();
  let said = "";
  try {
    const done = changePin({
      userId: Number(formData.get("userId")),
      newPin: String(formData.get("newPin") ?? ""),
      currentPin: String(formData.get("currentPin") ?? "") || undefined,
      byUserId: by,
    });
    // Changing a PIN signs that account out everywhere, which is the point. On
    // your own, that is this session, so the message is for the owner resetting
    // somebody else's — the case where nothing on the screen moves.
    said = done.wasSelf
      ? "Your PIN is changed. Sign in again with the new one."
      : `${done.name}'s PIN is changed. They will be asked for the new one next time.`;
  } catch (e) {
    redirectWith(e);
  }
  revalidatePath("/settings");
  // Outside the try: `redirect` reports itself by throwing.
  /*
    Back to the card it was pressed on, not to the top of the page.

    The message used to land above "People", several hundred pixels above the
    button, on a screen with a card per person. The owner pressed Save, the
    page redrew, nothing near their finger changed, and they reported the
    button as dead — three times. A confirmation that cannot be seen from where
    the action happened is not a confirmation.
  */
  const who = Number(formData.get("userId"));
  redirect(`/settings?ok=${encodeURIComponent(said)}&who=${who}#user-${who}`);
}

async function toggleActive(formData: FormData): Promise<void> {
  "use server";
  const by = await guard();
  try {
    setActive({
      userId: Number(formData.get("userId")),
      active: formData.get("active") === "1",
      byUserId: by,
    });
  } catch (e) {
    redirectWith(e);
  }
  revalidatePath("/settings");
}

async function updateRole(formData: FormData): Promise<void> {
  "use server";
  const by = await guard();
  try {
    setRole({
      userId: Number(formData.get("userId")),
      role: formData.get("role") === "owner" ? "owner" : "staff",
      byUserId: by,
    });
  } catch (e) {
    redirectWith(e);
  }
  revalidatePath("/settings");
}

/**
 * The shop's rule on selling and mixing past zero.
 *
 * One rule, one screen, covering every product, every chemical and every
 * ingredient a recipe reaches for. It used to be a number per item, which meant
 * nobody set it: when a customer is standing there the shop finds the goods
 * somewhere, and walking to Products & prices to raise a limit first is not a
 * thing that happens.
 */
/**
 * What one person may see and do, beyond selling.
 *
 * The form posts every box that is ticked and nothing for the ones that are
 * not, so what arrives IS the answer — a permission the owner has just
 * un-ticked has to disappear, not linger because nothing was sent to remove it.
 */
async function savePermissions(formData: FormData) {
  "use server";

  const owner = await requireOwner();
  let said = "";
  try {
    const saved = setPermissions({
      userId: Number(formData.get("userId")),
      permissions: formData.getAll("permission").map(String),
      byUserId: owner.id,
    });
    said = permissionsSaid(saved.name, saved.permissions);
  } catch (e) {
    redirectWith(e);
  }
  revalidatePath("/settings");
  // Their menu is drawn from this, and the shop runs on one phone that may
  // already be open on the till.
  revalidatePath("/", "layout");
  /*
    Saving used to be silent, and a silent save on this form is indistinguishable
    from a dead button: the only thing a successful save changes on the screen is
    that the boxes stay exactly where the owner put them. An owner pressed it,
    saw nothing move, and reported it as broken.

    Outside the try on purpose — `redirect` reports itself by throwing, and a
    catch around it would swallow it and report a save that worked as a failure.
  */
  /*
    Back to the card it was pressed on, not to the top of the page.

    The message used to land above "People", several hundred pixels above the
    button, on a screen with a card per person. The owner pressed Save, the
    page redrew, nothing near their finger changed, and they reported the
    button as dead — three times. A confirmation that cannot be seen from where
    the action happened is not a confirmation.
  */
  const who = Number(formData.get("userId"));
  redirect(`/settings?ok=${encodeURIComponent(said)}&who=${who}#user-${who}`);
}

async function saveOversell(formData: FormData): Promise<void> {
  "use server";
  const by = await guard();
  const limit = Number(formData.get("oversell_limit") ?? 0);
  setOversellPolicy(
    {
      all: formData.get("oversell_all") === "1",
      capMilli: Number.isFinite(limit) && limit > 0 ? Math.round(limit * 1000) : 0,
    },
    by,
  );
  revalidatePath("/settings");
  revalidatePath("/sell");
  revalidatePath("/mix");
}

async function saveDiscountPin(formData: FormData): Promise<void> {
  "use server";
  const by = await guard();
  setDiscountNeedsPin(formData.get("discount_pin") === "1", by);
  revalidatePath("/settings");
  revalidatePath("/sell");
}

async function saveShop(formData: FormData): Promise<void> {
  "use server";
  const by = await guard();
  /*
    The day the books start.

    Stored as a plain business date, or emptied to count everything. Every
    report holds its own range inside it — see `clampRange` in reports.ts — so
    the trial run this shop did before going live stops being averaged into a
    real month's profit.
  */
  const books = String(formData.get("books_start") ?? "").trim();
  setSetting("books_start", /^\d{4}-\d{2}-\d{2}$/.test(books) ? books : "", by);
  setSetting("shop_name", String(formData.get("shop_name") ?? ""), by);
  setSetting("shop_address", String(formData.get("shop_address") ?? ""), by);
  setSetting("shop_phone", String(formData.get("shop_phone") ?? ""), by);
  setSetting("shop_kra_pin", String(formData.get("shop_kra_pin") ?? ""), by);
  const float = Number(formData.get("cash_float") ?? 0);
  setSetting("cash_float_cents", String(Number.isFinite(float) ? toCents(float) : 0), by);
  revalidatePath("/settings");
  revalidatePath("/day-close");
}

/**
 * Show a service error as a message on the page, not as a crash.
 *
 * This used to `throw`, which in a server action renders Next's raw error page
 * and dumps the owner out of the app — on the exact screen whose own banner
 * tells them to change their PIN, and exactly when they fumble it. Redirecting
 * back with the message keeps them on the screen with their bearings.
 */
function redirectWith(e: unknown): never {
  const message = e instanceof UserError ? e.message : "That did not work. Please try again.";
  redirect(`/settings?err=${encodeURIComponent(message)}`);
}

/**
 * Say in words what somebody may now do.
 *
 * At module scope rather than beside the action that uses it: an action
 * carries its closure across the wire, and a function cannot be serialised, so
 * a helper declared inside one takes the whole action down on the first click.
 */
function permissionsSaid(name: string, keys: readonly string[]): string {
  if (!keys.length) return `${name} may now sell and nothing more.`;
  const labels = keys
    .map((k) => PERMISSIONS.find((p) => p.key === k)?.label.toLowerCase() ?? k)
    .sort();
  const list =
    labels.length === 1
      ? labels[0]
      : `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
  return `${name} may now see and do: ${list}.`;
}

export default async function SettingsPage(props: {
  searchParams: Promise<{ err?: string; ok?: string; who?: string }>;
}) {
  const { err, ok, who } = await props.searchParams;
  // Which card the message belongs beside. Absent for anything not about one
  // person, which still shows at the top as before.
  const okFor = Number(who) || 0;
  const me = await currentUser();
  if (!me) {
    return <Alert tone="bad">Please sign in.</Alert>;
  }
  if (me.role !== "owner") {
    return (
      <div>
        <PageTitle title="Users & settings" />
        <Alert tone="bad">
          Only the owner can manage accounts. Ask the owner to sign in on this phone.
        </Alert>
      </div>
    );
  }

  const users = listUsers();
  const granted = new Map(users.map((u) => [u.id, grantedTo(u)] as const));
  const oversell = oversellPolicy();
  const discountPin = discountNeedsPin();
  const books = booksStart();
  const firstSaleDate =
    get<{ d: string }>(
      `SELECT date(MIN(at), '+3 hours') AS d FROM sales WHERE status = 'completed'`,
    )?.d ?? "";
  const demo = usersOnDemoPin();
  const build = buildStamp();
  const shopName = getSetting("shop_name", "Riziki Industrial Chemicals");
  const shopAddress = getSetting(
    "shop_address",
    "Obedi House, Ground Floor, Room A26 — Ronald Ngara Street, Nairobi CBD",
  );
  const shopPhone = getSetting("shop_phone", "+254 723 496 434");
  const kraPin = getSetting("shop_kra_pin", "");
  const floatCents = Number(getSetting("cash_float_cents", "0")) || 0;

  return (
    // Everything here is a form, so each column stays at reading width — but
    // three stacked cards in a 672px gutter is 1800px of scrolling for what
    // fits beside itself. The cap widens; the columns inside it do not.
    <div className="lg:max-w-3xl xl:max-w-5xl 2xl:max-w-6xl">
      <PageTitle
        title="Users & settings"
        subtitle="Who can use the system, and the details that appear on an invoice"
      />

      {err ? (
        <div className="mb-3">
          <Alert tone="bad">{err}</Alert>
        </div>
      ) : null}

      {/* What a save did, in words. The forms on this screen change nothing
          visible when they work, so without this the buttons read as dead.
          A message about one person is shown on that person's card instead —
          beside the button that produced it. */}
      {ok && !okFor ? (
        <div className="mb-3">
          <Alert tone="good">{ok}</Alert>
        </div>
      ) : null}

      {demo.length > 0 ? (
        <Alert tone="bad">
          <strong>Change the starting PINs before the shop opens.</strong>{" "}
          {demo.map((u) => u.name).join(" and ")}{" "}
          {demo.length === 1 ? "still opens" : "still open"} with the PIN the system shipped
          with, which anyone who has seen a demo already knows.
        </Alert>
      ) : null}

      <SectionLabel>People</SectionLabel>
      <div className="grid gap-2 md:grid-cols-2 2xl:grid-cols-3">
        {users.map((u) => (
          // The id is what lets a save scroll back to the person it was about.
          <Card key={u.id} id={`user-${u.id}`}>
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-bold">{u.name}</span>
                  <Chip tone={u.role === "owner" ? "brand" : "neutral"}>
                    {u.role === "owner" ? "Owner" : "Attendant"}
                  </Chip>
                  {u.active ? null : <Chip tone="bad">Switched off</Chip>}
                  {u.active && u.demo_pin ? <Chip tone="warn">Starting PIN</Chip> : null}
                  {u.id === me.id ? <Chip tone="good">You</Chip> : null}
                </div>
                <div className="mt-0.5 text-xs text-muted">
                  {u.last_login ? `Last signed in ${formatDateTime(u.last_login)}` : "Never signed in"}
                </div>
              </div>
            </div>

            <details className="mt-3">
              <summary className="cursor-pointer text-sm font-bold text-brand">
                Change PIN
              </summary>
              <form action={updatePin} className="mt-2.5 space-y-2.5">
                <input type="hidden" name="userId" value={u.id} />
                {u.id === me.id ? (
                  <Field label="Your current PIN">
                    <input
                      className={inputClass}
                      type="password"
                      name="currentPin"
                      inputMode="numeric"
                      autoComplete="off"
                      required
                    />
                  </Field>
                ) : null}
                <Field
                  label="New PIN"
                  hint="Four digits. Not 1234, 0000 or four the same."
                >
                  <input
                    className={inputClass}
                    type="password"
                    name="newPin"
                    inputMode="numeric"
                    autoComplete="off"
                    required
                  />
                </Field>
                <Button type="submit" className="w-full">
                  {u.id === me.id ? "Change my PIN" : `Reset ${u.name}'s PIN`}
                </Button>
              </form>
            </details>

            {/*
              THE WORD "ROLE", ON THE SCREEN.

              The control was here all along — two buttons under the PIN fold —
              but nothing on the page said the word anybody goes looking for,
              and on your own card the buttons are hidden altogether, which
              reads as "this system cannot do it" rather than "not on yourself".
              An owner hunted for this twice. A label and one sentence fix it.
            */}
            <div className="mt-2.5 border-t border-line pt-2.5">
              <div className="text-[11px] font-bold uppercase tracking-[0.1em] text-muted">
                Role
              </div>
              {u.id === me.id ? (
                <p className="mt-1 text-xs text-muted">
                  {u.role === "owner" ? "Owner" : "Attendant"} — your own. You cannot change your
                  own role or switch off your own account; another owner can.
                </p>
              ) : (
                <div className="mt-1.5 flex flex-wrap gap-2">
                  <form action={updateRole}>
                    <input type="hidden" name="userId" value={u.id} />
                    <input type="hidden" name="role" value={u.role === "owner" ? "staff" : "owner"} />
                    <Button type="submit" variant="ghost">
                      Make {u.role === "owner" ? "an attendant" : "an owner"}
                    </Button>
                  </form>
                  <form action={toggleActive}>
                    <input type="hidden" name="userId" value={u.id} />
                    <input type="hidden" name="active" value={u.active ? "0" : "1"} />
                    <Button type="submit" variant={u.active ? "danger" : "ghost"}>
                      {u.active ? "Switch off" : "Switch back on"}
                    </Button>
                  </form>
                </div>
              )}
              {u.id === me.id ? null : (
                <p className="mt-1.5 text-[11px] text-muted">
                  {u.role === "owner"
                    ? "An owner sees cost prices, profit and every recipe, and can void a sale."
                    : "An attendant sells, stocks and closes the day. No cost, no profit, no recipes."}
                </p>
              )}
            </div>

            {/*
              WHAT THIS ONE PERSON MAY SEE.

              Two roles fit a shop of two people and stop fitting it at three:
              a manager records the deliveries and counts the stock, and has no
              business knowing what a drum of Ungerol cost. So the attendant's
              role is the floor and these boxes are what is added to it, by
              name, for this person only.

              Not shown for an owner, because there is nothing to show: an owner
              passes every check by being an owner, and boxes that could not be
              un-ticked would be a lie about what this screen does.
            */}
            {u.role === "owner" ? (
              <p className="mt-2.5 border-t border-line pt-2.5 text-[11px] text-muted">
                An owner sees and does everything. To limit what somebody sees, make them an
                attendant first, then tick only what they need.
              </p>
            ) : (
              <form action={savePermissions} className="mt-2.5 border-t border-line pt-2.5">
                <input type="hidden" name="userId" value={u.id} />
                {ok && okFor === u.id ? (
                  <div className="mb-2">
                    <Alert tone="good">{ok}</Alert>
                  </div>
                ) : null}
                <div className="text-[11px] font-bold uppercase tracking-[0.1em] text-muted">
                  What they may see and do
                </div>
                <div className="mt-1.5 space-y-1.5">
                  {PERMISSIONS.map((p) => {
                    const held = granted.get(u.id)?.includes(p.key) ?? false;
                    return (
                      <label key={p.key} className="flex items-start gap-2.5">
                        <input
                          type="checkbox"
                          name="permission"
                          value={p.key}
                          defaultChecked={held}
                          className="mt-0.5 h-5 w-5 shrink-0"
                        />
                        <span className="min-w-0">
                          <span className="block text-[13px] font-semibold">{p.label}</span>
                          <span className="block text-[11px] text-muted">{p.detail}</span>
                        </span>
                      </label>
                    );
                  })}
                </div>
                {/*
                  A FILLED BUTTON, NOT A GHOST.

                  This was a white pill with a hairline border sitting under six
                  bold labels, and the owner read it as greyed out — "the button
                  is not active". It was never disabled; it just looked it. The
                  one control on this card that writes something now looks like
                  the one control that writes something.
                */}
                <Button type="submit" className="mt-2 w-full sm:w-auto">
                  Save what they may see
                </Button>
                <p className="mt-1.5 text-[11px] text-muted">
                  Accounts, the activity log, the exports and the backup stay the owner&apos;s alone
                  and cannot be granted.
                </p>
              </form>
            )}
          </Card>
        ))}
      </div>

      {/* Two short, unrelated forms: on a laptop they belong side by side
          rather than one below the fold of the other. */}
      <div className="xl:grid xl:grid-cols-2 xl:items-start xl:gap-x-5 2xl:gap-x-6">
      <div>
      <SectionLabel>Add someone</SectionLabel>
      <Card>
        <form action={addAttendant} className="space-y-2.5 xl:space-y-3">
          <Field label="Name">
            <input className={inputClass} name="name" required placeholder="e.g. Grace" />
          </Field>
          <Field label="Starting PIN" hint="They can change it themselves once they sign in.">
            <input
              className={inputClass}
              type="password"
              name="pin"
              inputMode="numeric"
              autoComplete="off"
              required
            />
          </Field>
          <Field label="Role — what can they do?">
            <select className={inputClass} name="role" defaultValue="staff">
              <option value="staff">Attendant — sell, stock and mix</option>
              <option value="owner">Owner — everything, including formulas and profit</option>
            </select>
          </Field>
          <Button type="submit" className="w-full">
            Add to the system
          </Button>
        </form>
      </Card>
      </div>

      <div>
      {/*
        Which version is running.

        Here rather than hidden in a log because the question it answers is one
        the owner will ask out loud — "I updated the server, why does it look
        the same?" — and until now nothing on any screen could answer it. If the
        version below is not the one that was just deployed, the build did not
        take, and that is a different problem from the feature being missing.
      */}
      <SectionLabel>This system</SectionLabel>
      <Card>
        {build ? (
          <dl className="space-y-1 text-sm">
            <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-line py-1">
              <dt className="text-muted">Version</dt>
              <dd className="font-bold tnum">{build.commit}</dd>
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-line py-1">
              <dt className="text-muted">Installed</dt>
              <dd className="font-semibold">{build.builtAt}</dd>
            </div>
            {build.subject ? (
              <div className="py-1">
                <dt className="text-muted">What changed</dt>
                <dd className="mt-0.5 font-medium">{build.subject}</dd>
              </div>
            ) : null}
          </dl>
        ) : (
          <p className="text-sm text-muted">
            This build carries no version stamp, which means it was made by hand
            rather than by the deploy script. Run{" "}
            <code className="rounded bg-wash px-1 font-mono text-[12px]">
              sh deploy/update.sh
            </code>{" "}
            on the server and this will fill in.
          </p>
        )}
      </Card>

      <SectionLabel>Giving a discount</SectionLabel>
      <Card>
        <form action={saveDiscountPin} className="space-y-2.5 xl:space-y-3">
          <Field
            label="When a price goes below the floor"
            hint="The floor sits close to what the thing cost, so going under it gives the shop's money away. Asking for your PIN is right when you are here to be asked — and loses the sale when you are at a supplier and a wholesale customer is haggling at the counter."
          >
            <select className={inputClass} name="discount_pin" defaultValue={discountPin ? "1" : "0"}>
              <option value="1">Ask for the owner&apos;s PIN</option>
              <option value="0">Allow it — and write it down</option>
            </select>
          </Field>
          <p className="text-xs text-muted">
            {discountPin
              ? "Nobody may sell below the floor without your PIN. Each one is recorded either way."
              : "Anyone at the counter may go below the floor. Every one is still written to the activity log with the product, the list price, what was charged and who charged it — you are trading approving them for reading them."}
          </p>
          <p className="text-xs text-muted">
            Selling ABOVE the ceiling always asks for your PIN, whatever this is set to. That is not
            a discount somebody negotiated, it is a customer being overcharged, and you hear about
            that one after they have gone.
          </p>
          <Button type="submit" className="w-full">
            Save
          </Button>
        </form>
      </Card>

      <SectionLabel>Selling past zero</SectionLabel>
      <Card>
        <form action={saveOversell} className="space-y-2.5 xl:space-y-3">
          <Field
            label="When the shelf is empty"
            hint="A till that refuses what the shop can fetch in two minutes sends the goods out of the door unrecorded, which is worse than a number somebody can see and settle."
          >
            <select className={inputClass} name="oversell_all" defaultValue={oversell.all ? "1" : "0"}>
              <option value="1">Sell it anyway — fetched from next door</option>
              <option value="0">Refuse it — nothing leaves that is not there</option>
            </select>
          </Field>
          <Field
            label="How far past zero"
            hint="In the thing's own unit: 20 means 20 kg, 20 L or 20 pieces. Leave it at 0 for no limit."
          >
            <input
              className={inputClass}
              type="number"
              name="oversell_limit"
              min="0"
              step="any"
              defaultValue={oversell.capMilli ? oversell.capMilli / 1000 : 0}
            />
          </Field>
          <p className="text-xs text-muted">
            {oversell.all
              ? oversell.capMilli > 0
                ? `Anything may be sold or mixed up to ${oversell.capMilli / 1000} past zero. What it goes short by is what is owed next door, and the next delivery settles it on its own.`
                : "Anything may be sold or mixed past zero, with no limit. What it goes short by is what is owed next door, and the next delivery settles it on its own."
              : "Nothing may be sold or mixed past what the shelf holds, except an item given its own allowance under Products & prices."}
          </p>
          <Button type="submit" className="w-full">
            Save
          </Button>
        </form>
      </Card>

      <SectionLabel>Shop details</SectionLabel>
      <Card>
        <form action={saveShop} className="space-y-2.5 xl:space-y-3">
          <Field label="Business name" hint="Printed at the top of every invoice.">
            <input className={inputClass} name="shop_name" defaultValue={shopName} />
          </Field>
          <Field label="Address" hint="Printed on invoices and customer statements.">
            <input className={inputClass} name="shop_address" defaultValue={shopAddress} />
          </Field>
          <Field label="Phone">
            <input className={inputClass} name="shop_phone" defaultValue={shopPhone} />
          </Field>
          <Field label="KRA PIN" hint="Needed on an invoice once eTIMS is switched on.">
            <input className={inputClass} name="shop_kra_pin" defaultValue={kraPin} placeholder="P000000000X" />
          </Field>
          <Field
            label="Cash float in the drawer"
            hint="The money kept in the drawer for change. Day close expects to find it there, so leave it at 0 if you do not keep one."
          >
            <input
              className={inputClass}
              type="number"
              name="cash_float"
              min="0"
              step="any"
              defaultValue={floatCents ? fromCents(floatCents) : 0}
            />
          </Field>
          <p className="text-xs text-muted">
            Currently expecting {formatKes(floatCents)}{" "}
            in the drawer before the day’s takings.
          </p>
          <Field
            label="The books start on"
            hint="The day the shop was cleared and started trading on this system. Reports count nothing before it, so a trial run cannot sit inside a real month's profit. Leave it empty to count everything."
          >
            <input
              className={inputClass}
              type="date"
              name="books_start"
              defaultValue={books}
              max={businessDate()}
            />
          </Field>
          <p className="text-xs text-muted">
            {books
              ? `Reports count from ${books}.`
              : firstSaleDate
                ? `Nothing set, so reports go back to the first sale ever recorded, on ${firstSaleDate}.`
                : "Nothing set, and no sales recorded yet."}
          </p>
          <Button type="submit" className="w-full">
            Save
          </Button>
        </form>
      </Card>
      </div>
      </div>

      <p className="mt-4 text-xs text-muted">
        Every change here is recorded against your name. PINs are never stored or written to
        that record — only the fact that one was changed.{" "}
        <Link href="/settings/printer" className="font-bold text-brand">
          Printer setup →
        </Link>
      </p>
    </div>
  );
}
