import Link from "next/link";
import { requireOrg, getOrgProfile } from "@/server/org";
import { formatMoney, formatAmount } from "@/server/money";
import { fmtDate } from "@/server/queries";
import { loadDashboard } from "@/server/dashboard";
import { StatusBadge } from "@/components/status-badge";
import { EmptyState } from "@/components/page-header";
import { Accordion } from "@/components/accordion";
import { HeroCarousel, type HeroCard } from "@/components/hero-carousel";
import { runDueRecurring } from "@/server/recurring";
import { chaseSummary } from "@/server/reminder-queue";
import { appBaseUrl } from "@/server/config";

export const metadata = { title: "Dashboard" };

// Quick-action glyphs (kept local so the dashboard stays a lean server component).
const ICN = {
  invoice: "M6 2h9l3 3v17l-3-2-3 2-3-2-3 2V2zM9 8h6M9 12h6M9 16h4",
  quote: "M6 2h8l4 4v16H6zM14 2v4h4M9 13h6M9 17h4",
  users: "M16 21v-2a4 4 0 00-4-4H6a4 4 0 00-4 4v2M9 11a4 4 0 100-8 4 4 0 000 8zM22 21v-2a4 4 0 00-3-3.87M16 3.13A4 4 0 0116 11",
  wallet: "M3 7a2 2 0 012-2h12a2 2 0 012 2v2M3 7v10a2 2 0 002 2h14a2 2 0 002-2v-4M21 13h-4a2 2 0 010-4h4z",
  truck: "M1 4h13v10H1zM14 8h4l3 3v3h-7zM5.5 18a1.5 1.5 0 100-3 1.5 1.5 0 000 3zM18.5 18a1.5 1.5 0 100-3 1.5 1.5 0 000 3z",
  box: "M21 8l-9-5-9 5 9 5 9-5zM3 8v8l9 5 9-5V8M12 13v8",
  receipt: "M5 3h14v18l-2.5-1.6L14 21l-2-1.4L10 21l-2.5-1.6L5 21zM8.5 8h7M8.5 12h7",
  chart: "M3 3v18h18M8 15v3M13 10v8M18 6v12",
  bell: "M18 8a6 6 0 10-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.73 21a2 2 0 01-3.46 0",
} as const;

function DIcon({ d, className = "h-6 w-6" }: { d: string; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <path d={d} />
    </svg>
  );
}

export default async function DashboardPage() {
  const { db, organizationId } = await requireOrg();

  // Generate any recurring invoices that have come due since the last visit.
  await runDueRecurring(db, organizationId);

  const now = new Date();
  // All figures come back pre-aggregated from SQL (a handful of rows), plus the
  // org profile — fetched together so it's one round-trip's worth of latency.
  // chaseSummary also SENDS any reminders that have come due, which is what
  // keeps the feature working for vendors who never set up a cron.
  const [profile, d, chase] = await Promise.all([
    getOrgProfile(db, organizationId),
    loadDashboard(db, organizationId, now),
    chaseSummary(db, organizationId, await appBaseUrl(), now),
  ]);
  const cur = profile?.currency ?? "KES";

  const {
    totalInvoiced,
    totalPaid,
    outstanding,
    overdue,
    overdueCount,
    openCount,
    draftCount,
    monthRevenue,
    monthExpenses,
    monthNet,
    recent,
    topClients,
    noData,
    attention,
    flow,
  } = d;

  // Whole-shilling formatting for the compact stat chips (no cents, so the
  // figures never get clipped in their narrow cards).
  const whole = (v: number) => formatAmount(v).replace(/\.\d+$/, "");

  // Warm greeting in East Africa Time (server clock is UTC).
  const eatHour = (now.getUTCHours() + 3) % 24;
  const greeting = eatHour < 12 ? "Good morning" : eatHour < 17 ? "Good afternoon" : "Good evening";

  const heroCards: HeroCard[] = [
    {
      label: "You're owed",
      amount: formatAmount(outstanding),
      cur,
      chips: [
        { text: `${openCount} open invoice${openCount === 1 ? "" : "s"}` },
        ...(overdue > 0 ? [{ text: `${overdueCount} overdue · ${whole(overdue)}`, amber: true }] : []),
      ],
      link: { href: "/invoices", label: "View all →" },
    },
    {
      label: "Received this month",
      amount: formatAmount(monthRevenue),
      cur,
      chips: [{ text: `All-time ${whole(totalPaid)}` }],
      link: { href: "/receipts", label: "Receipts →" },
    },
    {
      label: "Net this month",
      amount: formatAmount(monthNet),
      cur,
      chips: [{ text: `Income ${whole(monthRevenue)}` }, { text: `Expenses ${whole(monthExpenses)}` }],
    },
  ];

  const quick: { href: string; label: string; icon: keyof typeof ICN; primary?: boolean }[] = [
    { href: "/invoices/new", label: "Invoice", icon: "invoice", primary: true },
    { href: "/invoices?status=unpaid", label: "Get paid", icon: "wallet" },
    { href: "/quotations/new", label: "Quote", icon: "quote" },
    { href: "/expenses/new", label: "Expense", icon: "receipt" },
  ];

  return (
    <div className="space-y-5">
      {/* Greeting + swipeable money cards */}
      <p className="px-1 text-sm font-medium text-muted">{greeting} 👋</p>
      <HeroCarousel cards={heroCards} />

      {/* Quick actions: the four jobs people open the app for. */}
      <section className="grid grid-cols-4 gap-2 lg:max-w-lg">
        {quick.map((a) => (
          <Link key={a.label} href={a.href} className="tp-press group flex flex-col items-center gap-1.5 rounded-2xl py-1">
            <span
              className={`grid h-14 w-14 place-items-center rounded-[18px] transition-transform group-active:scale-90 ${
                a.primary ? "bg-brand-600 text-white shadow-[0_8px_18px_-8px_rgba(5,150,105,0.8)]" : "border border-line bg-surface text-brand-700"
              }`}
            >
              <DIcon d={ICN[a.icon]} />
            </span>
            <span className="text-center text-[12px] font-semibold leading-tight text-ink">{a.label}</span>
          </Link>
        ))}
      </section>

      {noData ? (
        <EmptyState
          title="Let’s get you started"
          body="Add a client, then create your first invoice. It takes about 30 seconds, and receipts are made for you as payments come in."
          action={{ href: "/clients/new", label: "Add your first client" }}
        />
      ) : (
        <>
          {/* Needs attention: the money that is late or due next, one tap from chasing it. */}
          <div className="grid gap-5 lg:grid-cols-2 lg:items-start">
          {attention.length > 0 && (
            <section className="card overflow-hidden">
              <header className="flex items-center justify-between px-4 pb-1 pt-4">
                <h2 className="text-[15px] font-bold text-ink">Needs attention</h2>
                <Link href="/reminders" className="text-xs font-semibold text-brand-700">
                  {chase.needsYou > 0 ? `Chase queue · ${chase.needsYou}` : "Chase queue"} →
                </Link>
              </header>
              <ul className="divide-y divide-line">
                {attention.map((a) => {
                  const late = a.daysOverdue !== null && a.daysOverdue > 0;
                  const when =
                    a.daysOverdue === null
                      ? "No due date"
                      : late
                        ? `${a.daysOverdue} day${a.daysOverdue === 1 ? "" : "s"} overdue`
                        : a.daysOverdue === 0
                          ? "Due today"
                          : `Due in ${-a.daysOverdue} day${a.daysOverdue === -1 ? "" : "s"}`;
                  return (
                    <li key={a.id}>
                      <Link href={`/invoices/${a.id}`} className="flex items-center gap-3 px-4 py-3 active:bg-canvas">
                        <span className={`grid h-10 w-10 flex-none place-items-center rounded-full text-sm font-bold ${late ? "tp-tint-bad" : "tp-tint-warn"}`}>
                          {(a.clientName ?? "?").trim().charAt(0).toUpperCase()}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[15px] font-semibold text-ink">{a.clientName ?? "—"}</span>
                          <span className={`block text-xs font-medium ${late ? "tp-text-bad" : "tp-text-warn"}`}>
                            {a.number} · {when}
                          </span>
                        </span>
                        <span className="tp-amt flex-none text-[15px] font-bold tabular-nums text-ink">{whole(a.balanceDue)}</span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          {/* Cash flow: invoiced vs collected, six months, drawn on the server (no chart library). */}
          <CashFlow flow={flow} cur={cur} />
          </div>

          {/* Recent invoices */}
          <section className="card overflow-hidden">
            <header className="flex items-center justify-between px-4 pb-1 pt-4">
              <h2 className="text-[15px] font-bold text-ink">Recent invoices</h2>
              <Link href="/invoices" className="text-xs font-semibold text-brand-700">See all →</Link>
            </header>
            {recent.length === 0 ? (
              <p className="px-4 py-8 text-center text-sm text-muted">No invoices yet.</p>
            ) : (
              <ul className="divide-y divide-line">
                {recent.map((r) => (
                  <li key={r.id}>
                    <Link href={`/invoices/${r.id}`} className="flex items-center gap-3 px-4 py-3 active:bg-canvas">
                      <span className="grid h-10 w-10 flex-none place-items-center rounded-full tp-tint-brand text-sm font-bold">
                        {(r.clientName ?? "?").trim().charAt(0).toUpperCase()}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[15px] font-semibold text-ink">{r.clientName ?? "—"}</span>
                        <span className="block text-xs text-muted">{r.number} · {fmtDate(r.issueDate)}</span>
                      </span>
                      <span className="flex flex-none flex-col items-end gap-1">
                        <span className="tp-amt text-[15px] font-bold tabular-nums text-ink">{whole(r.total)}</span>
                        <StatusBadge status={r.status} />
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {topClients.length > 0 && (
            <Accordion
              items={[
                {
                  title: "Top clients",
                  meta: String(topClients.length),
                  bodyClassName: "p-5",
                  content: (
                    <ul className="space-y-3">
                      {topClients.map((c) => (
                        <li key={c.id} className="flex items-center justify-between text-sm">
                          <Link href={`/clients/${c.id}`} className="text-ink hover:text-brand-700">{c.name}</Link>
                          <span className="tp-amt tabular-nums font-medium text-ink">{formatMoney(c.total, cur)}</span>
                        </li>
                      ))}
                    </ul>
                  ),
                },
              ]}
            />
          )}
        </>
      )}
    </div>
  );
}

/** Six months of invoiced (light) vs collected (brand) as plain SVG bars. */
function CashFlow({ flow, cur }: { flow: { key: string; label: string; invoiced: number; collected: number }[]; cur: string }) {
  const max = Math.max(1, ...flow.flatMap((f) => [f.invoiced, f.collected]));
  const thisMonth = flow[flow.length - 1];
  const W = 320;
  const H = 120;
  const slot = W / flow.length;
  const bw = Math.min(14, slot / 3.2);
  const y = (v: number) => H - Math.max(v > 0 ? 3 : 0, (v / max) * H);
  const compact = (v: number) => {
    const k = v / 100;
    return k >= 1_000_000 ? `${(k / 1_000_000).toFixed(1)}M` : k >= 1000 ? `${Math.round(k / 1000)}K` : String(Math.round(k));
  };
  return (
    <section className="card p-4">
      <header className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-[15px] font-bold text-ink">Cash flow</h2>
          <p className="text-xs text-muted">Last 6 months</p>
        </div>
        <div className="text-right">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-muted">Collected in {thisMonth.label}</p>
          <p className="tp-amt text-lg font-bold tabular-nums text-ink">{cur} {compact(thisMonth.collected)}</p>
        </div>
      </header>
      <svg viewBox={`0 0 ${W} ${H + 22}`} className="mt-3 max-h-56 w-full" role="img" aria-label={`Invoiced and collected per month, last 6 months. This month collected ${cur} ${compact(thisMonth.collected)}.`}>
        {flow.map((f, i) => {
          const x = i * slot + slot / 2;
          return (
            <g key={f.key}>
              <rect x={x - bw - 1.5} y={y(f.invoiced)} width={bw} height={H - y(f.invoiced)} rx={4} className="fill-brand-100" />
              <rect x={x + 1.5} y={y(f.collected)} width={bw} height={H - y(f.collected)} rx={4} className="fill-brand-600" />
              <text x={x} y={H + 16} textAnchor="middle" className={`fill-current text-[10px] ${i === flow.length - 1 ? "font-bold text-ink" : "text-muted"}`}>{f.label}</text>
            </g>
          );
        })}
      </svg>
      <div className="mt-2 flex gap-4 text-xs text-muted">
        <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm bg-brand-100" /> Invoiced</span>
        <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm bg-brand-600" /> Collected</span>
      </div>
    </section>
  );
}
