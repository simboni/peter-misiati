import { redirect } from "next/navigation";
import { refresh } from "next/cache";
import { currentUser, requireUser, can } from "@/lib/auth";
import { markSrc } from "@/lib/brand";
import { all, audit } from "@/lib/db";
import {
  authoriseOwnerPin,
  cartTotal,
  creditStatus,
  lastOrderFor,
  recordSale,
  topSellerItemIds,
  SaleError,
} from "@/lib/sales";
import { mixFor, listFormulas } from "@/lib/production";
import { recipeCost } from "@/lib/recipe-cost";
import { getPrintSettings, receiptFromInvoice } from "@/lib/print-settings";
import { getInvoice } from "@/lib/credit";
import { formatKes } from "@/lib/units";
import { setCounterPrice, PriceError } from "@/lib/pricing";
import { bundlesByItem, bundlesByFormula } from "@/lib/bundles";
import { filledByItem } from "@/lib/packing";
import { allowanceOf, oversellPolicy } from "@/lib/borrowing";
import SellClient, {
  type MixOffer,
  type RecipeChoice,
  type RepeatOrder,
  type SalePayload,
  type SellCustomer,
  type SellItem,
  type SellState,
} from "./sell-client";

// Stock and prices change with every sale; never serve a cached counter.
export const dynamic = "force-dynamic";

/**
 * Record a sale.
 *
 * The counter sends prices, not the server's own list prices, because haggling
 * is normal here. Everything is re-validated: `recordSale` refuses a price
 * below the item's floor unless an owner PIN came with it, refuses tenders
 * that overshoot the bill, and refuses a weighed quantity larger than the
 * ledger says is in the store.
 */
async function sellAction(_prev: SellState, payload: SalePayload): Promise<SellState> {
  "use server";

  const user = await requireUser();

  try {
    // One PIN, one meaning: the owner is standing here and approves this sale.
    // It authorises a below-floor price and credit beyond what was agreed —
    // both are the same decision, made by the same person, about one sale.
    let approvedBy: number | null = null;
    if (payload.ownerPin) {
      approvedBy = authoriseOwnerPin(payload.ownerPin);
      if (!approvedBy) {
        return { status: "pin", message: "That is not an owner's PIN. Ask the owner to approve this sale." };
      }
    }

    /*
      CREDIT NO LONGER STOPS AT THE COUNTER. The shop asked for this plainly.

      It used to demand an owner's PIN whenever a customer had no agreed limit
      or the sale would push them past one. In a shop where the owner is not
      always standing there, that did not stop the credit — it stopped the SALE,
      and what happened instead was the goods going out with nothing recorded
      against anybody, which is worse than a debt on the books.

      So the credit goes through. What does not change: the sale still has to
      name who owes it (`recordSale` refuses an unpaid balance with no
      customer), the debt still lands in the debtors book under that name, and
      the activity log now carries a line naming the attendant and the state of
      that account at the moment they allowed it. The control moved from asking
      permission to keeping a record — which is the control that works when
      nobody is there to ask.

      Beyond-the-floor PRICES still need the owner's PIN. That is a different
      question: a discount is money gone, where credit is money owed and named.
    */
    const customerId = payload.customerId ?? null;
    if (customerId) {
      const totalCents = cartTotal(
        payload.lines.map((l) => ({
          unitPriceCents: l.unitPriceCents,
          units: l.units,
          basis: l.basis,
          qtyMilli: l.qtyMilli,
        })),
      );
      const paidCents = payload.tenders
        .filter((t) => t.method !== "credit")
        .reduce((s, t) => s + t.amountCents, 0);
      const creditCents = totalCents - paidCents;

      if (creditCents > 0) {
        const status = creditStatus(customerId, creditCents);
        if (status?.needsApproval) {
          audit(
            user.id,
            "credit_beyond_limit",
            "customer",
            customerId,
            status.noLimitAgreed
              ? `${status.name} took ${formatKes(creditCents)} on credit with no limit agreed — ` +
                `now owes ${formatKes(status.afterCents)}`
              : `${status.name} took ${formatKes(creditCents)} on credit past a ` +
                `${formatKes(status.limitCents)} limit — now owes ${formatKes(status.afterCents)}`,
          );
        }
      }
    }

    const result = recordSale({
      clientUuid: payload.clientUuid,
      userId: user.id,
      tier: payload.tier,
      lines: payload.lines,
      tenders: payload.tenders,
      customerId,
      floorOverrideBy: approvedBy,
    });

    // Pull fresh stock counts and top sellers back into the grid.
    refresh();

    /*
      The receipt, built here and handed back with the sale.

      Without it the counter had nothing to print: the `done` state carried four
      totals and no lines, so an automatic receipt could only happen after
      somebody tapped through to the invoice page — which is not automatic, it
      is a tap plus a page load with a customer waiting. The server has just
      written the sale and can answer the question for free.

      Built from the snapshot columns rather than from what the phone sent, so
      the paper says what the till recorded: the real prices, the real invoice
      number, the real discount.
    */
    const invoice = getInvoice(result.saleId);

    return {
      status: "done",
      saleId: result.saleId,
      totalCents: result.totalCents,
      paidCents: result.paidCents,
      outstandingCents: result.outstandingCents,
      receipt: invoice ? receiptFromInvoice(invoice, getPrintSettings()) : undefined,
    };
  } catch (err) {
    if (err instanceof SaleError) {
      if (err.code === "below_floor") return { status: "pin", message: err.message };
      return { status: "error", message: err.message };
    }
    throw err;
  }
}

/**
 * "Same as last time" — what this customer bought on their last completed sale.
 *
 * Only quantities come back. The counter re-prices everything at today's list,
 * because reviving a price agreed three weeks ago would be a way to sell below
 * today's floor with nobody having decided to.
 */
async function lastOrderAction(customerId: number): Promise<RepeatOrder | null> {
  "use server";

  await requireUser();
  const order = lastOrderFor(customerId);
  if (!order) return null;

  return {
    at: order.at,
    lines: order.lines.map((l) => ({
      itemId: l.itemId,
      name: l.name,
      units: l.units,
      qtyMilli: l.qtyMilli,
      weighed: l.weighed,
      available: l.available,
    })),
  };
}

/**
 * Price a recipe up as the chemicals that go into it.
 *
 * **Open to attendants, unlike the kit builder it replaces.** That was
 * owner-only to keep recipe quantities off a staff screen, and there is no
 * longer anything to keep: the shop sells the mix as its ingredients, so the
 * quantities are printed on the customer's own receipt. A rule that hides a
 * number from the person at the counter while handing it to whoever walks in is
 * not protecting anything — it only stops the sale from being made.
 *
 * If the owner would rather this stayed his alone, the guard goes back here,
 * and the Products board simply stops appearing for staff.
 */
async function mixAction(versionId: number, targetMilli: number): Promise<MixOffer | null> {
  "use server";

  const user = await requireUser();
  if (!Number.isFinite(targetMilli) || targetMilli <= 0) return null;

  const mix = mixFor(versionId, Math.round(targetMilli));

  /*
    The buying side, for whoever is allowed to see it.

    `recipeCost` is built on the same `mixFor` call this panel bills from, so
    the cost is against the very drum the sale would weigh out of — costing
    against a different row would give a margin nobody could reproduce.

    Keyed by item so a recipe that reaches for the same chemical twice cannot
    line the two lists up wrongly.
  */
  const seesCost = can(user, "cost");
  const costOf = new Map<number, number>();
  let totalCostCents: number | undefined;
  if (seesCost) {
    const costed = recipeCost(versionId, Math.round(targetMilli));
    for (const i of costed.ingredients) {
      if (i.itemId !== null) costOf.set(i.itemId, i.costCents);
    }
    totalCostCents = costed.totalCents;
  }

  return {
    versionId: mix.versionId,
    formulaName: mix.formulaName,
    unit: mix.unit,
    targetMilli: mix.targetMilli,
    totalCents: mix.totalCents,
    sellable: mix.sellable,
    possibleMilli: mix.possibleMilli,
    totalCostCents,
    ingredients: mix.ingredients.map((i) => ({
      itemId: i.itemId,
      chemicalName: i.chemicalName,
      unit: i.unit,
      qtyMilli: i.qtyMilli,
      rateCents: i.rateCents,
      amountCents: i.amountCents,
      availableMilli: i.availableMilli,
      unlisted: i.unlisted,
      legacyPackPriced: i.legacyPackPriced,
      unpriced: i.unpriced,
      short: i.short,
      costCents: i.itemId !== null ? costOf.get(i.itemId) : undefined,
    })),
  };
}

/**
 * Keep a price agreed at the counter as the shop's price from now on.
 *
 * Open to attendants, like the price screen it replaces. The person who opens
 * the shop is the person the supplier's new price reaches first, and the floor
 * is what makes handing them this safe: they can raise anything and lower
 * nothing past the minimum the owner set without his PIN.
 */
async function keepPriceAction(
  itemId: number,
  priceCents: number,
  ownerPin?: string,
): Promise<{ ok: true; message: string } | { ok: false; error: string; needsPin: boolean }> {
  "use server";

  const user = await requireUser();

  let approvedBy: number | null = null;
  if (ownerPin) {
    approvedBy = authoriseOwnerPin(ownerPin);
    if (!approvedBy) {
      return { ok: false, error: "That is not an owner's PIN.", needsPin: true };
    }
  }

  try {
    const result = setCounterPrice({
      itemId,
      priceCents,
      userId: user.id,
      allowOutsideBand: approvedBy !== null,
    });

    // The grid and the top-sellers strip both quote the list price; without
    // this the tile would still show the old one until the next navigation,
    // and the attendant would reasonably conclude nothing had happened.
    refresh();

    return {
      ok: true,
      message: result.changed
        ? `${result.name} is now ${formatKes(result.newCents)}.`
        : `${result.name} was already that price.`,
    };
  } catch (err) {
    const message = err instanceof PriceError ? err.message : "Could not change that price.";
    // Outside the band is the one refusal an owner standing here can overrule.
    return { ok: false, error: message, needsPin: /floor|ceiling|least|most/i.test(message) };
  }
}

interface ItemRow {
  id: number;
  name: string;
  kind: string;
  price_basis: "pack" | "unit";
  canonical_unit: "kg" | "L" | "pcs";
  unit_label: string;
  size_milli: number;
  price_cents: number;
  oversell_milli: number;
  qty_milli: number;
  search: string;
}

export default async function SellPage() {
  const user = await currentUser();
  if (!user) redirect("/login");

  // `floor_cents`, `ceiling_cents` and `cost_cents` are deliberately not
  // selected: a chemical's floor sits close to its cost price, and staff must
  // never receive cost. A price outside the band is offered, refused by the
  // server, and only then does the counter learn a limit exists.
  const rows = all<ItemRow>(
    `SELECT i.id, i.name, i.kind, i.price_basis, i.canonical_unit, i.unit_label, i.size_milli,
            i.price_cents, i.oversell_milli,
            COALESCE(SUM(m.delta_milli), 0) AS qty_milli,
            LOWER(i.name || ' ' || COALESCE(c.name, '') || ' ' || COALESCE(c.aliases, '')) AS search
       FROM items i
       LEFT JOIN chemicals c ON c.id = i.chemical_id
       LEFT JOIN stock_movements m ON m.item_id = i.id
      WHERE i.active = 1 AND i.sellable = 1
      GROUP BY i.id
      ORDER BY i.name`,
  );

  /*
    Every bundle on the board, in one read.

    Asking per item would be a hundred round trips on a phone that is often on
    one bar, and the counter needs them all up front: the size sheet has to open
    the instant a tile is tapped, not after a request.
  */
  const bundles = bundlesByItem();
  /*
    And how many of each size are actually standing filled, for the few products
    that are poured in advance. Absent for everything else, which is not a count
    of zero: a chemical weighed out of the drum has no filled jerricans and that
    is not a shortage.
  */
  const filled = filledByItem();

  /*
    The things this shop makes, as opposed to the things it buys in.

    A mixed-in-advance recipe puts its output on a shelf as an ordinary item,
    and an ordinary item landed on the Chemicals board — buried among forty-odd
    raw materials, when it is precisely what the Products board is for: a
    finished thing a customer asks for by name. The board's own comment says
    "Products no longer means bottles on a shelf — the shop stopped mixing its
    own", and the shop has started again.
  */
  const made = new Set(
    all<{ output_item_id: number }>(
      `SELECT output_item_id FROM formulas WHERE output_item_id IS NOT NULL AND active = 1`,
    ).map((r) => r.output_item_id),
  );

  /*
    The shop's rule on selling past zero, worked out here rather than on the
    phone.

    The counter is sent one number per item — how far this may go past zero —
    with the shop's general rule and the item's own allowance already reconciled
    into it. The till has no business knowing which of the two it came from, and
    a rule the phone worked out for itself would be a second copy of it to keep
    in step. Null is "the shop named no limit".
  */
  const policy = oversellPolicy();
  const roomPastZero = (oversellMilli: number): number | null => {
    const allow = allowanceOf({ id: 0, oversell_milli: oversellMilli }, policy);
    return Number.isFinite(allow) ? allow : null;
  };

  const items: SellItem[] = rows.map((r) => ({
    id: r.id,
    basis: r.price_basis === "unit" ? "unit" : "pack",
    unit: r.canonical_unit,
    name: r.name,
    unitLabel: r.unit_label,
    sizeMilli: r.size_milli,
    priceCents: r.price_cents,
    qtyMilli: r.qty_milli,
    search: r.search,
    made: made.has(r.id),
    oversellMilli: roomPastZero(r.oversell_milli ?? 0),
    bundles: (bundles.get(r.id) ?? []).map((b) => ({
      id: b.id,
      sizeMilli: b.sizeMilli,
      priceCents: b.priceCents,
      floorCents: b.floorCents,
      filled: filled.has(r.id) ? (filled.get(r.id)!.get(b.id) ?? 0) : null,
    })),
  }));

  /**
   * The recipe board.
   *
   * A formula is not a thing on a shelf — it is a shopping list the counter can
   * fill in one tap. Tapping one asks how much the customer is making and bills
   * the chemicals for it, which is the whole of what the shop means by selling
   * a product now.
   */
  const recipeBundles = bundlesByFormula();

  /*
    What each recipe can be found by.

    The counter's search runs on the phone, over data already sent, so that a
    till on a dying connection still finds things. That means the text to match
    on has to travel with the recipe — and it has to be the same text the item
    search uses, or "sles" would find the chemical and miss the three products
    made out of it.

    So: the recipe's own name, plus every ingredient's name and the aliases the
    shop knows it by. One query for the whole board, keyed by version, because
    a recipe's ingredients belong to its current version and not to the recipe.
  */
  const recipeSearch = new Map(
    all<{ version_id: number; text: string }>(
      `SELECT fi.formula_version_id AS version_id,
              LOWER(GROUP_CONCAT(c.name || ' ' || COALESCE(c.aliases, ''), ' ')) AS text
         FROM formula_items fi
         JOIN chemicals c ON c.id = fi.chemical_id
        GROUP BY fi.formula_version_id`,
    ).map((r) => [r.version_id, r.text ?? ""]),
  );

  const recipes: RecipeChoice[] = listFormulas()
    .filter((f) => f.ingredient_count > 0)
    /*
      A recipe that is MIXED IN ADVANCE is not offered here at all.

      Its ingredients already left the shelf when the batch was mixed, and what
      they made is on the Chemicals board as an ordinary product with its own
      stock. Billing it here as well would take the concentrate a second time —
      once into the drum of mild, once out of the drum it was made from — and
      nothing downstream would notice. This one line is the whole interlock
      between the two ways a recipe can work; see lib/mixing.ts.
    */
    .filter((f) => f.output_item_id === null)
    /*
      And not one the owner has taken off the counter.

      Same interlock as the line above, for a different reason: that one stops
      the concentrate leaving the books twice, this one is the owner saying a
      recipe is not the counter's to sell.
    */
    .filter((f) => !f.hidden)
    .map((f) => ({
      versionId: f.version_id,
      formulaId: f.id,
      name: f.name,
      refSizeMilli: f.ref_size_milli,
      refUnit: f.ref_unit,
      ingredientCount: f.ingredient_count,
      search: `${f.name} ${recipeSearch.get(f.version_id) ?? ""}`.toLowerCase(),
      bundles: (recipeBundles.get(f.id) ?? []).map((b) => ({
        id: b.id,
        sizeMilli: b.sizeMilli,
        priceCents: b.priceCents,
        floorCents: b.floorCents,
        // A recipe mixed to order has nothing standing on a shelf to count.
        filled: null,
      })),
    }));

  const customers: SellCustomer[] = all<{
    id: number;
    name: string;
    kind: "retail" | "wholesale";
    credit_limit_cents: number;
    owed: number;
  }>(
    `SELECT c.id, c.name, c.kind, c.credit_limit_cents,
            COALESCE((SELECT SUM(s.total_cents - s.paid_cents)
                        FROM sales s
                       WHERE s.customer_id = c.id AND s.status = 'completed'), 0) AS owed
       FROM customers c
      WHERE c.active = 1
      ORDER BY c.name`,
  ).map((c) => ({
    id: c.id,
    name: c.name,
    kind: c.kind === "wholesale" ? "wholesale" : "retail",
    limitCents: c.credit_limit_cents,
    outstandingCents: c.owed,
  }));

  return (
    <SellClient
      items={items}
      topSellerIds={topSellerItemIds(6)}
      customers={customers}
      isOwner={user.role === "owner"}
      userId={user.id}
      // The shop's letterhead only — nothing owner-sensitive — so a queued
      // sale can print or PDF a receipt entirely on the phone, with no
      // server to ask, before the till has ever seen the sale.
      printer={getPrintSettings()}
      logoSrc={markSrc()}
      recipes={recipes}
      onLastOrder={lastOrderAction}
      onMix={mixAction}
      onKeepPrice={keepPriceAction}
      // The counter may still be looking at this page hours later, served from
      // the service worker cache with no network. Stamping the read means a
      // stale stock count can be labelled as stale instead of read as gospel.
      stockAsOf={new Date().toISOString()}
      action={sellAction}
    />
  );
}
