/**
 * Reporting, day-close and export queries.
 *
 * Three rules shape everything in this file:
 *
 *  1. **Africa/Nairobi, always.** The shop is UTC+3 with no daylight saving.
 *     Every grouping uses `date(at, '+3 hours')` (or `strftime('%Y-%m', at,
 *     '+3 hours')`). Group by raw UTC and a 22:30 sale lands on tomorrow, the
 *     drawer disagrees with the report, and the owner accuses staff of theft
 *     over an arithmetic bug. This is the single most important line here.
 *
 *  2. **Snapshots, never re-joins.** Revenue and cost of goods come from
 *     `sale_lines.line_total_cents` / `sale_lines.cost_cents`, which were frozen
 *     at the moment of sale. `items` is joined only for things that are not
 *     money-in-history: the item's `kind` (business line) and its current cost
 *     when valuing stock still on the shelf.
 *
 *  3. **Aggregate in SQL.** These screens run on a cheap Android phone over a
 *     slow link. Nothing here pulls a row per sale; the exports page through in
 *     bounded chunks.
 *
 * `sale_lines.cost_cents` is the cost of the WHOLE line, matching the
 * `purchase_lines.cost_cents` convention ("total for the line"). Cost of goods
 * sold is therefore a plain SUM of it.
 */

import { all, get } from "./db.ts";
import { businessDate, pct } from "./units.ts";
import { valueAtCost } from "./stock-service.ts";

/** SQL modifier that turns a stored UTC timestamp into shop time. */
export const SHOP_SHIFT = "+3 hours";

// --------------------------------------------------------------- date helpers

/** "2026-08-03" -> "2026-08" */
export function monthKey(date: string): string {
  return date.slice(0, 7);
}

/** First calendar day of a month key. */
export function monthStart(ym: string): string {
  return `${ym}-01`;
}

/** Last calendar day of a month key, so range filters are exact. */
export function monthEnd(ym: string): string {
  const [y, m] = ym.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${ym}-${String(last).padStart(2, "0")}`;
}

/**
 * The last `n` month keys ending with the month `from` falls in, oldest first.
 * Built from the shop-time business date, not the server's local clock.
 */
export function lastMonths(n: number, from: string = businessDate()): string[] {
  const [y, m] = from.split("-").map(Number);
  const out: string[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(y, m - 1 - i, 1));
    out.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
  }
  return out;
}

/** Month name the owner reads on the chart: "Aug". */
export function monthLabel(ym: string): string {
  const [y, m] = ym.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString("en-GB", {
    month: "short",
    timeZone: "UTC",
  });
}

export interface DateRange {
  from: string; // inclusive business date, "YYYY-MM-DD"
  to: string; // inclusive business date
}

export function monthRange(ym: string): DateRange {
  return { from: monthStart(ym), to: monthEnd(ym) };
}

export function dayRange(date: string): DateRange {
  return { from: date, to: date };
}

// ------------------------------------------------------- when the books start

/*
  THE DAY THE SHOP STARTED KEEPING THESE BOOKS.

  Every system has a before. This one was set up, trialled, emptied and set up
  again — and the trial's sales, its made-up prices and its practice deliveries
  are still in the ledger, because nothing here is ever deleted. Averaged into a
  month's profit they are not a small error: a practice sale at a practice price
  is pure invented margin, and the owner reads the total and says the figures
  are wrong. He is right.

  So the books have a start date. Before it, nothing is counted: not sales, not
  cost of goods, not expenses, not discounts, not shrinkage. The rows stay where
  they are — they happened, and the stock they moved is real — they simply sit
  outside the period every report reads.

  It is one date for the whole shop, set once by the owner and stamped
  automatically by the scripts that empty the shop for a fresh start.
*/
const BOOKS_KEY = "books_start";

/** The first business date the reports will count. Empty means "everything". */
export function booksStart(): string {
  const row = get<{ value: string }>(`SELECT value FROM settings WHERE key = ?`, BOOKS_KEY);
  const value = (row?.value ?? "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : "";
}

/**
 * Hold a range inside the books.
 *
 * Applied inside every report rather than at the call sites, so no screen can
 * forget it and no future one can be written without it. A range that ends
 * before the books start comes back empty — `from` after `to` — which every
 * BETWEEN below reads as no rows, which is the truth: the shop was not keeping
 * these books yet.
 */
export function clampRange(range: DateRange): DateRange {
  const start = booksStart();
  if (!start || range.from >= start) return range;
  return { from: start, to: range.to };
}

/** The month a chart may start at, given the books. */
function clampMonths(keys: string[]): string[] {
  const start = booksStart();
  if (!start) return keys;
  const startMonth = start.slice(0, 7);
  const kept = keys.filter((k) => k >= startMonth);
  // Never hand back nothing: a shop whose books start this month still has a
  // chart, it just has one bar on it.
  return kept.length ? kept : keys.slice(-1);
}

// ------------------------------------------------------------- the period

/**
 * The periods a report is read over.
 *
 * Named rather than free-form because the owner asks the same six questions —
 * how did today go, this week, this month, last month, the year — and typing
 * two dates to answer one of them is work the screen should have done. "Custom"
 * is there for the seventh question, which is usually an auditor's.
 */
export const PERIODS = ["today", "week", "month", "last-month", "year", "custom"] as const;
export type Period = (typeof PERIODS)[number];

export const PERIOD_LABEL: Record<Period, string> = {
  today: "Today",
  week: "This week",
  month: "This month",
  "last-month": "Last month",
  year: "This year",
  custom: "Pick dates",
};

export function isPeriod(v: string | undefined): v is Period {
  return !!v && (PERIODS as readonly string[]).includes(v);
}

/**
 * Shift a business date by whole days, staying in "YYYY-MM-DD".
 *
 * Exported because "the day before" is wanted in three places now and three
 * copies of a date calculation is three chances to get one of them wrong.
 */
export function shiftDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`); // midday, so a DST step cannot roll the date
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * What a named period means, ending today.
 *
 * The week runs Monday to today rather than the last seven days: the shop
 * closes its books by the calendar week, and "this week" meaning "since
 * Monday" is what the owner means when he says it.
 */
export function periodRange(period: Period, today: string, from?: string, to?: string): DateRange {
  if (period === "custom") {
    const a = from || today;
    const b = to || today;
    // Typed backwards is a typo, not an empty report.
    return a <= b ? { from: a, to: b } : { from: b, to: a };
  }
  if (period === "today") return dayRange(today);

  if (period === "week") {
    const dow = new Date(`${today}T12:00:00Z`).getUTCDay(); // 0 = Sunday
    const backToMonday = dow === 0 ? 6 : dow - 1;
    return { from: shiftDays(today, -backToMonday), to: today };
  }

  if (period === "month") return { from: `${today.slice(0, 7)}-01`, to: today };

  if (period === "last-month") {
    const first = new Date(`${today.slice(0, 7)}-01T12:00:00Z`);
    first.setUTCMonth(first.getUTCMonth() - 1);
    return monthRange(first.toISOString().slice(0, 7));
  }

  return { from: `${today.slice(0, 4)}-01-01`, to: today };
}

/** "1–25 Aug 2026", or one date when the period is a single day. */
export function describeRange(range: DateRange): string {
  const fmt = (d: string, opts: Intl.DateTimeFormatOptions) =>
    new Date(`${d}T12:00:00Z`).toLocaleDateString("en-GB", { ...opts, timeZone: "UTC" });

  if (range.from === range.to) return fmt(range.from, { day: "numeric", month: "short", year: "numeric" });

  const sameYear = range.from.slice(0, 4) === range.to.slice(0, 4);
  const sameMonth = sameYear && range.from.slice(0, 7) === range.to.slice(0, 7);

  const left = sameMonth
    ? fmt(range.from, { day: "numeric" })
    : fmt(range.from, { day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }) });

  return `${left} – ${fmt(range.to, { day: "numeric", month: "short", year: "numeric" })}`;
}

// ------------------------------------------------------------------ day close

export interface DayTotals {
  date: string;
  salesCents: number;
  saleCount: number;
  cashInCents: number;
  mpesaCents: number;
  creditCents: number;
  expenseCashCents: number;
  expenseMpesaCents: number;
  /** Cash handed back over the counter today for goods that came back. */
  refundCashCents: number;
  /** Refunds sent back by phone today. */
  refundMpesaCents: number;
  /** M-Pesa in, less M-Pesa refunded — what the statement will show. */
  mpesaNetCents: number;
  /** The value of everything that came back today, however it was settled. */
  returnedCents: number;
  /** What should physically be in the drawer: cash taken minus cash paid out. */
  floatCents: number;
  expectedCashCents: number;
}

/**
 * Everything the evening cash count needs, for one Nairobi business date.
 *
 * Payments are grouped by the payment's own timestamp rather than the sale's,
 * because a debtor settling an old invoice puts money in *today's* drawer.
 */
export function dayTotals(date: string = businessDate()): DayTotals {
  const sales = get<{ total: number; n: number }>(
    `SELECT COALESCE(SUM(total_cents), 0) AS total, COUNT(*) AS n
       FROM sales
      WHERE status = 'completed'
        AND date(at, '+3 hours') = ?`,
    date,
  );

  // Cash and M-Pesa are counted by when the money arrived (payment date), because
  // that is what's in the drawer tonight — including a debtor paying off an old
  // invoice today.
  const tenders = get<{ cash: number; mpesa: number }>(
    `SELECT COALESCE(SUM(CASE WHEN p.method = 'cash'  THEN p.amount_cents END), 0) AS cash,
            COALESCE(SUM(CASE WHEN p.method = 'mpesa' THEN p.amount_cents END), 0) AS mpesa
       FROM payments p
       JOIN sales s ON s.id = p.sale_id
      WHERE s.status = 'completed'
        AND date(p.at, '+3 hours') = ?`,
    date,
  );

  // Credit *given* today = today's sales minus what was actually collected on
  // them. An explicit "Credit" tender only ever recorded part of this — the
  // ordinary case (an attendant simply under-paying the bill) left no row at all,
  // so this line used to read low on nearly every real part-payment. Deriving it
  // from the shortfall captures both.
  const creditRow = get<{ credit: number }>(
    `SELECT COALESCE(SUM(s.total_cents), 0)
            - COALESCE(SUM((SELECT COALESCE(SUM(p.amount_cents), 0)
                              FROM payments p
                             WHERE p.sale_id = s.id
                               AND p.method IN ('cash', 'mpesa'))), 0)
            - COALESCE(SUM((SELECT COALESCE(SUM(r.credit_cents), 0)
                              FROM returns r
                             WHERE r.sale_id = s.id)), 0) AS credit
       FROM sales s
      WHERE s.status = 'completed'
        AND date(s.at, '+3 hours') = ?`,
    date,
  );

  /*
    GOODS THAT CAME BACK TODAY.

    Counted by the return's own date, not the sale's, for the same reason
    payments are: a drum brought back this afternoon against last week's
    invoice comes out of THIS evening's drawer.

    A refund is real money leaving — cash out of the till, or an M-Pesa sent
    back — so it has to come off what the count expects to find. A credit
    moves nothing; it only reduces what that customer owes, which the credit
    figure above already accounts for.
  */
  const refunds = get<{ cash: number; mpesa: number; returned_total: number }>(
    `SELECT COALESCE(SUM(CASE WHEN method = 'cash'  THEN refund_cents END), 0) AS cash,
            COALESCE(SUM(CASE WHEN method = 'mpesa' THEN refund_cents END), 0) AS mpesa,
            COALESCE(SUM(refund_cents + credit_cents), 0) AS returned_total
       FROM returns
      WHERE date(at, '+3 hours') = ?`,
    date,
  );

  const expenses = get<{ cash: number; mpesa: number }>(
    `SELECT COALESCE(SUM(CASE WHEN method = 'cash'  THEN amount_cents END), 0) AS cash,
            COALESCE(SUM(CASE WHEN method = 'mpesa' THEN amount_cents END), 0) AS mpesa
       FROM expenses
      WHERE date(at, '+3 hours') = ?`,
    date,
  );

  const cashIn = tenders?.cash ?? 0;
  const expenseCash = expenses?.cash ?? 0;
  const refundCash = refunds?.cash ?? 0;
  const refundMpesa = refunds?.mpesa ?? 0;
  const mpesaIn = tenders?.mpesa ?? 0;

  const floatRow = get<{ value: string }>(
    `SELECT value FROM settings WHERE key = 'cash_float_cents'`,
  );
  const floatCents = Number(floatRow?.value ?? 0) || 0;

  return {
    date,
    salesCents: sales?.total ?? 0,
    saleCount: sales?.n ?? 0,
    cashInCents: cashIn,
    mpesaCents: mpesaIn,
    creditCents: creditRow?.credit ?? 0,
    expenseCashCents: expenseCash,
    expenseMpesaCents: expenses?.mpesa ?? 0,
    refundCashCents: refundCash,
    refundMpesaCents: refundMpesa,
    mpesaNetCents: mpesaIn - refundMpesa,
    returnedCents: refunds?.returned_total ?? 0,
    floatCents,
    // The float is money that was in the drawer before trading started, so the
    // count at close should find it on top of the day's takings. Without it a
    // shop that keeps change would read as over by the same amount every night,
    // and a real shortage would hide inside that noise.
    //
    // A cash refund comes off for the same reason an expense does: the note
    // physically left the drawer. Without this line the count reads short by
    // every refund given, and the attendant is asked to explain a shortage
    // the system itself created.
    expectedCashCents: floatCents + cashIn - expenseCash - refundCash,
  };
}

export interface DayCloseRow {
  id: number;
  business_date: string;
  expected_cash_cents: number;
  counted_cash_cents: number;
  variance_cents: number;
  mpesa_cents: number;
  credit_cents: number;
  note: string;
  closed_by: number | null;
  closed_by_name: string | null;
  closed_at: string;
}

/** The last few closes, so a pattern of shortages is visible at a glance. */
export function recentCloses(limit = 7): DayCloseRow[] {
  return all<DayCloseRow>(
    `SELECT d.*, u.name AS closed_by_name
       FROM day_closes d
       LEFT JOIN users u ON u.id = d.closed_by
      ORDER BY d.business_date DESC
      LIMIT ?`,
    limit,
  );
}

export function closeForDate(date: string): DayCloseRow | undefined {
  return get<DayCloseRow>(
    `SELECT d.*, u.name AS closed_by_name
       FROM day_closes d
       LEFT JOIN users u ON u.id = d.closed_by
      WHERE d.business_date = ?`,
    date,
  );
}

/**
 * How alarming a variance is. A few shillings is rounding or a mis-keyed price;
 * a large gap is a conversation. Thresholds are absolute because the shop thinks
 * in shillings, not percentages.
 */
export type VarianceTone = "good" | "warn" | "bad";

export const VARIANCE_WARN_CENTS = 5_00; // KES 5
export const VARIANCE_BAD_CENTS = 100_00; // KES 100

export function varianceTone(varianceCents: number): VarianceTone {
  const gap = Math.abs(varianceCents);
  if (gap === 0) return "good";
  if (gap <= VARIANCE_WARN_CENTS) return "good";
  if (gap <= VARIANCE_BAD_CENTS) return "warn";
  return "bad";
}

// ------------------------------------------------------------------- expenses

export const EXPENSE_CATEGORIES = [
  "Rent",
  "Transport",
  "Airtime",
  "Casual labour",
  "Packaging",
  "Utilities",
  "Other",
] as const;

export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];

export function isExpenseCategory(v: string): v is ExpenseCategory {
  return (EXPENSE_CATEGORIES as readonly string[]).includes(v);
}

export interface ExpenseRow {
  id: number;
  at: string;
  business_date: string;
  category: string;
  amount_cents: number;
  method: "cash" | "mpesa";
  note: string;
  user_name: string | null;
}

export function expensesForMonth(ym: string, limit = 200): ExpenseRow[] {
  return all<ExpenseRow>(
    `SELECT e.id, e.at, date(e.at, '+3 hours') AS business_date, e.category,
            e.amount_cents, e.method, e.note, u.name AS user_name
       FROM expenses e
       LEFT JOIN users u ON u.id = e.user_id
      WHERE strftime('%Y-%m', e.at, '+3 hours') = ?
      ORDER BY e.at DESC
      LIMIT ?`,
    ym,
    limit,
  );
}

export function expenseTotalForMonth(ym: string): { totalCents: number; count: number } {
  const row = get<{ total: number; n: number }>(
    `SELECT COALESCE(SUM(amount_cents), 0) AS total, COUNT(*) AS n
       FROM expenses
      WHERE strftime('%Y-%m', at, '+3 hours') = ?`,
    ym,
  );
  return { totalCents: row?.total ?? 0, count: row?.n ?? 0 };
}

export function expensesByCategory(ym: string): Array<{ category: string; total_cents: number }> {
  return all<{ category: string; total_cents: number }>(
    `SELECT category, COALESCE(SUM(amount_cents), 0) AS total_cents
       FROM expenses
      WHERE strftime('%Y-%m', at, '+3 hours') = ?
      GROUP BY category
      ORDER BY total_cents DESC`,
    ym,
  );
}

/**
 * Expenses over any window, searched, and paged.
 *
 * WHAT WAS WRONG. The screen showed the current month and nothing else: no way
 * to look at last month, no way to find "that lorry we paid for in August", and
 * a hard cap of 200 rows with nothing saying so. An expense screen a shop
 * cannot look backwards from is a form with a receipt stapled to it.
 *
 * The month version above is kept and still used for the month's own totals,
 * which is a different question and rightly a different query.
 */
export interface ExpenseQuery {
  page?: number;
  perPage?: number;
  /** A word from the note, the category, or the person who entered it. */
  q?: string;
  range?: DateRange | null;
  /** One category, exactly as it is spelled on the buttons. */
  category?: string;
}

export function listExpenses(query: ExpenseQuery = {}): {
  rows: ExpenseRow[];
  total: number;
  totalCents: number;
  page: number;
  pages: number;
} {
  const size = Math.max(1, Math.min(200, Math.trunc(query.perPage ?? 25)));
  const where: string[] = [];
  const args: unknown[] = [];

  if (query.range) {
    where.push(`date(e.at, '+3 hours') BETWEEN ? AND ?`);
    args.push(query.range.from, query.range.to);
  }
  if (query.category && isExpenseCategory(query.category)) {
    where.push(`e.category = ?`);
    args.push(query.category);
  }
  const needle = (query.q ?? "").trim();
  if (needle) {
    const like = `%${needle.toLowerCase()}%`;
    where.push(`(lower(e.note) LIKE ? OR lower(e.category) LIKE ? OR lower(u.name) LIKE ?)`);
    args.push(like, like, like);
  }

  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const from = `FROM expenses e LEFT JOIN users u ON u.id = e.user_id`;

  // The total is of what matches, not of the month. A screen that filters the
  // rows and not the total invites somebody to read one against the other.
  const head = get<{ n: number; total: number }>(
    `SELECT COUNT(*) AS n, COALESCE(SUM(e.amount_cents), 0) AS total ${from} ${clause}`,
    ...args,
  );
  const total = head?.n ?? 0;
  const pages = Math.max(1, Math.ceil(total / size));
  const current = Math.min(Math.max(1, Math.trunc(query.page ?? 1) || 1), pages);

  const rows = all<ExpenseRow>(
    `SELECT e.id, e.at, date(e.at, '+3 hours') AS business_date, e.category,
            e.amount_cents, e.method, e.note, u.name AS user_name
       ${from}
      ${clause}
      ORDER BY e.at DESC, e.id DESC
      LIMIT ? OFFSET ?`,
    ...args,
    size,
    (current - 1) * size,
  );

  return { rows, total, totalCents: head?.total ?? 0, page: current, pages };
}

/** What each category comes to over the same window — the chips' numbers. */
export function expenseCategoryTotals(
  range: DateRange | null,
): Array<{ category: string; total_cents: number; n: number }> {
  const clause = range ? `WHERE date(at, '+3 hours') BETWEEN ? AND ?` : "";
  const args = range ? [range.from, range.to] : [];
  return all<{ category: string; total_cents: number; n: number }>(
    `SELECT category, COALESCE(SUM(amount_cents), 0) AS total_cents, COUNT(*) AS n
       FROM expenses ${clause}
      GROUP BY category
      ORDER BY total_cents DESC`,
    ...args,
  );
}

// ---------------------------------------------------------------- profit & loss

/*
  ==========================================================================
  COST, AND THE TWO HALVES OF A MIXED PRODUCT
  ==========================================================================

  WHAT A LINE COST. The snapshot on the line is the truth wherever there is
  one. A delivery can be booked in before its invoice arrives, though — the
  note is in the lorry driver's pocket — and everything sold from it until the
  price turns up carries a cost of zero. Zero cost is not a cheap sale, it is
  an unknown one, and totalling it as written reports a 100% margin on goods
  the shop paid real money for. So a line with no cost of its own is valued at
  what that product costs today, and what had to be valued that way is reported
  beside the figure rather than buried in it.

  Written once, here, because it used to be written out four times and four
  copies of one rule are four chances for three of them to drift.

  THE TWO HALVES. A recipe sold at the counter is one economic act written as
  several rows: a priced line for the mixed product, carrying the charge and no
  cost, and unpriced ingredient lines underneath it carrying the cost and no
  charge. That shape is right — the receipt shows one price, the stock ledger
  shows five chemicals leaving, and neither is double counted.

  It is only right while something puts the halves back together. Totals do it
  by accident, because they sum everything. Anything that groups — per product,
  per line of business — does not, and reading the rows as they lie says the
  mix was free to make and the chemicals under it were given away. Both are
  false, both are loud, and an owner who sees "100% margin" on the one thing he
  knows costs him money is right to stop believing the whole screen.

  So the grouped reports below re-unite them: the ingredient lines are struck
  out as products in their own right, and their cost is moved onto the priced
  line that consumed them.
*/

/** What a line cost the shop: its own snapshot, else today's price, else zero. */
const LINE_COST_SQL = `
  CASE
    WHEN sl.cost_cents > 0 THEN sl.cost_cents
    WHEN sl.item_id IS NOT NULL AND COALESCE(i.cost_cents, 0) > 0
      THEN CAST(ROUND(1.0 * i.cost_cents * sl.qty_milli / 1000) AS INTEGER)
    ELSE 0
  END`;

/** True where the cost above is today's price standing in for the real one. */
const LINE_ESTIMATED_SQL = `
  (sl.cost_cents = 0 AND sl.item_id IS NOT NULL AND COALESCE(i.cost_cents, 0) > 0)`;

/** True where nothing at all is known about what a line cost. */
const LINE_UNCOSTED_SQL = `
  (sl.cost_cents = 0 AND sl.item_id IS NOT NULL AND COALESCE(i.cost_cents, 0) = 0)`;

/**
 * The priced line of a recipe sale — the mixed product itself.
 *
 * It is the one row on a sale with a bundle and a recipe version but no item,
 * because a thing the shop mixes to order is on nobody's shelf.
 */
const MIX_PARENT_SQL = `
  (sl.bundle_id IS NOT NULL AND sl.formula_version_id IS NOT NULL AND sl.item_id IS NULL)`;

/**
 * An ingredient line of a recipe sale.
 *
 * Tagged with the recipe version, on no bundle, and charged nothing. The last
 * of those three is what separates it from a recipe billed out AS its
 * chemicals — that route prices every line, and those lines are ordinary sales
 * of ordinary chemicals which must keep their own margins.
 */
const MIX_PART_SQL = `
  (sl.formula_version_id IS NOT NULL AND sl.bundle_id IS NULL AND sl.line_total_cents = 0)`;

/**
 * A mix sold with at least one ingredient costed at nothing.
 *
 * The parent line of a recipe sale carries no cost by design — the ingredient
 * lines under it do. So a mix whose chemicals have no cost price is not an
 * uncosted sale by any test above: the parent is meant to be zero, and the
 * ingredient lines are charged nothing so they fail the `line_total_cents > 0`
 * check too. It falls through every net, and the mix simply reports a margin
 * better than the one the shop is making.
 *
 * This is the net for it: a parent whose own ingredients came to nothing on at
 * least one line.
 */
const MIX_SHORT_SQL = `
  (${MIX_PARENT_SQL} AND EXISTS (
     SELECT 1 FROM sale_lines part
      WHERE part.sale_id = sl.sale_id
        AND part.formula_version_id = sl.formula_version_id
        AND part.bundle_id IS NULL
        AND part.line_total_cents = 0
        AND part.cost_cents = 0))`;

/*
  GOODS THAT CAME BACK, AND WHAT THEY DO TO PROFIT.

  A sale stands as written — `sales.total_cents` and the line's frozen cost
  are never edited, which is the whole point of an append-only ledger. So a
  return has to be subtracted alongside, not patched in.

  Revenue always comes off: the shop does not keep money for goods it does
  not keep. Cost comes off ONLY where the goods were restocked, and that one
  condition is what makes the two cases come out right:

    restocked  — revenue −3,800, cost −3,000. The margin reverses and the
                 drum is back on the shelf. Net effect on profit: −800.
    written off — revenue −3,800, cost untouched. The goods are gone AND the
                 money went back, so the day is out by the whole 3,800, of
                 which 3,000 is stock destroyed. Which is the truth.

  Summed from `return_lines` rather than from the head row, because the join
  would otherwise multiply a two-line return's money by two.
*/
const RETURNS_SQL = `
  SELECT COALESCE(SUM(rl.refund_cents), 0) AS revenue_back,
         COALESCE(SUM(CASE WHEN rl.restock = 1 THEN rl.cost_cents ELSE 0 END), 0) AS cost_back
    FROM return_lines rl
    JOIN returns r ON r.id = rl.return_id
   WHERE date(r.at, '+3 hours') BETWEEN ? AND ?`;

export interface ProfitSummary {
  salesCents: number;
  cogsCents: number;
  grossProfitCents: number;
  expensesCents: number;
  netProfitCents: number;
  saleCount: number;
  /**
   * How much of the cost above was valued at today's cost price because none
   * was recorded when the goods were sold. Zero on a shop with its prices in.
   */
  estimatedCostCents: number;
  /**
   * Sales whose cost is not known at all — no cost on the line, and none on the
   * product today. These show as pure profit and are not profit; the figure is
   * here so the screen can say so out loud instead of quietly overstating.
   */
  uncostedSalesCents: number;
  /**
   * Mixed products sold whose recipe was costed short, at the price they went
   * out at. Their profit is overstated by whatever the unpriced chemicals cost.
   */
  mixShortCents: number;
  /** Money handed back or credited for goods returned in this period. */
  returnedCents: number;
  /** The cost of the returned goods that went back on the shelf. */
  returnedCostCents: number;
}

/**
 * The headline the owner opens the app for.
 *
 * Net profit = sales − cost of goods sold − expenses. Cost of goods comes from
 * the per-line snapshot, so re-pricing an item tomorrow cannot change what last
 * month earned.
 */
export function profitSummary(asked: DateRange): ProfitSummary {
  // Nothing before the day the books start is ever counted; see `clampRange`.
  const range = clampRange(asked);
  const sales = get<{ total: number; n: number }>(
    `SELECT COALESCE(SUM(total_cents), 0) AS total, COUNT(*) AS n
       FROM sales
      WHERE status = 'completed'
        AND date(at, '+3 hours') BETWEEN ? AND ?`,
    range.from,
    range.to,
  );

  /*
    COST OF GOODS, AND WHAT TO DO WHEN NOBODY WROTE ONE DOWN.

    The line's own snapshot is the truth wherever there is one: what this cost
    the shop on the day it was sold, frozen so that re-pricing tomorrow cannot
    rewrite last month.

    But a delivery can be recorded without a price — the note is in the lorry
    driver's pocket, the owner enters the goods now and the money later — and
    everything sold from it before the price arrived carries a cost of zero.
    Zero cost is not a cheap sale, it is an unknown one, and summing it as
    written reports a 100% margin on goods the shop paid real money for. That is
    the "the profits are too high" complaint, in one line of SQL.

    So a line with no cost is valued at what that product costs today, and the
    amount of the bill that had to be valued that way is reported beside it.
    What is left — no cost on the line and no cost on the product either — is
    counted as unknown rather than free, and named.

    The mixed-product line of a recipe sale is deliberately not swept up in
    this: it has no item, and its cost sits on the ingredient lines underneath.
  */
  const cogs = get<{ total: number; estimated: number; uncosted: number; mix_short: number }>(
    `SELECT COALESCE(SUM(${LINE_COST_SQL}), 0) AS total,
            COALESCE(SUM(
              CASE WHEN ${LINE_ESTIMATED_SQL}
                   THEN CAST(ROUND(1.0 * i.cost_cents * sl.qty_milli / 1000) AS INTEGER)
                   ELSE 0 END), 0) AS estimated,
            COALESCE(SUM(
              CASE WHEN ${LINE_UNCOSTED_SQL} THEN sl.line_total_cents ELSE 0 END), 0) AS uncosted,
            COALESCE(SUM(
              CASE WHEN ${MIX_SHORT_SQL} THEN sl.line_total_cents ELSE 0 END), 0) AS mix_short
       FROM sale_lines sl
       JOIN sales s ON s.id = sl.sale_id
       LEFT JOIN items i ON i.id = sl.item_id
      WHERE s.status = 'completed'
        AND date(s.at, '+3 hours') BETWEEN ? AND ?`,
    range.from,
    range.to,
  );

  const expenses = get<{ total: number }>(
    `SELECT COALESCE(SUM(amount_cents), 0) AS total
       FROM expenses
      WHERE date(at, '+3 hours') BETWEEN ? AND ?`,
    range.from,
    range.to,
  );

  const back = get<{ revenue_back: number; cost_back: number }>(
    RETURNS_SQL,
    range.from,
    range.to,
  );

  const returnedCents = back?.revenue_back ?? 0;
  const returnedCostCents = back?.cost_back ?? 0;
  const salesCents = (sales?.total ?? 0) - returnedCents;
  const cogsCents = (cogs?.total ?? 0) - returnedCostCents;
  const expensesCents = expenses?.total ?? 0;
  const grossProfitCents = salesCents - cogsCents;

  return {
    salesCents,
    cogsCents,
    grossProfitCents,
    expensesCents,
    netProfitCents: grossProfitCents - expensesCents,
    saleCount: sales?.n ?? 0,
    estimatedCostCents: cogs?.estimated ?? 0,
    uncostedSalesCents: cogs?.uncosted ?? 0,
    mixShortCents: cogs?.mix_short ?? 0,
    returnedCents,
    returnedCostCents,
  };
}

// ------------------------------------------------------------ day by day

export interface DayProfit {
  date: string;
  salesCents: number;
  cogsCents: number;
  grossProfitCents: number;
  expensesCents: number;
  netProfitCents: number;
  saleCount: number;
}

/**
 * The period's profit, one line per trading day.
 *
 * A month's total answers "did we make money" and nothing else. The owner's
 * actual question is "which days", because that is the one that can be acted
 * on: a Tuesday that lost money is a Tuesday with an explanation — a delivery
 * paid for in cash, a batch mixed, a day of haggling — and a month lumped into
 * one figure hides every one of them.
 *
 * Days with nothing on them are left out rather than printed as zeros: a shop
 * that did not open has no line to read.
 *
 * Same arithmetic as `profitSummary`, day by day, including the cost fallback —
 * so the column adds up to the total above it instead of quietly disagreeing.
 */
export function dailyProfit(asked: DateRange): DayProfit[] {
  const range = clampRange(asked);

  const sales = all<{ d: string; total: number; n: number }>(
    `SELECT date(at, '+3 hours') AS d,
            COALESCE(SUM(total_cents), 0) AS total,
            COUNT(*) AS n
       FROM sales
      WHERE status = 'completed'
        AND date(at, '+3 hours') BETWEEN ? AND ?
      GROUP BY d`,
    range.from,
    range.to,
  );

  const cogs = all<{ d: string; total: number }>(
    `SELECT date(s.at, '+3 hours') AS d,
            COALESCE(SUM(${LINE_COST_SQL}), 0) AS total
       FROM sale_lines sl
       JOIN sales s ON s.id = sl.sale_id
       LEFT JOIN items i ON i.id = sl.item_id
      WHERE s.status = 'completed'
        AND date(s.at, '+3 hours') BETWEEN ? AND ?
      GROUP BY d`,
    range.from,
    range.to,
  );

  const expenses = all<{ d: string; total: number }>(
    `SELECT date(at, '+3 hours') AS d, COALESCE(SUM(amount_cents), 0) AS total
       FROM expenses
      WHERE date(at, '+3 hours') BETWEEN ? AND ?
      GROUP BY d`,
    range.from,
    range.to,
  );

  // Same adjustment as the total above it, grouped the same way — otherwise
  // the days stop adding up to the month and the owner trusts neither.
  const back = all<{ d: string; revenue_back: number; cost_back: number }>(
    `SELECT date(r.at, '+3 hours') AS d,
            COALESCE(SUM(rl.refund_cents), 0) AS revenue_back,
            COALESCE(SUM(CASE WHEN rl.restock = 1 THEN rl.cost_cents ELSE 0 END), 0) AS cost_back
       FROM return_lines rl
       JOIN returns r ON r.id = rl.return_id
      WHERE date(r.at, '+3 hours') BETWEEN ? AND ?
      GROUP BY d`,
    range.from,
    range.to,
  );

  const cogsBy = new Map(cogs.map((r) => [r.d, r.total]));
  const expBy = new Map(expenses.map((r) => [r.d, r.total]));
  const salesBy = new Map(sales.map((r) => [r.d, r]));
  const backBy = new Map(back.map((r) => [r.d, r]));

  // A day with an expense and no sale is still a day that lost money — and so
  // is a day whose only event was a drum coming back.
  const days = [...new Set([...salesBy.keys(), ...expBy.keys(), ...backBy.keys()])]
    .sort()
    .reverse();

  return days.map((d) => {
    const salesCents = (salesBy.get(d)?.total ?? 0) - (backBy.get(d)?.revenue_back ?? 0);
    const cogsCents = (cogsBy.get(d) ?? 0) - (backBy.get(d)?.cost_back ?? 0);
    const expensesCents = expBy.get(d) ?? 0;
    const grossProfitCents = salesCents - cogsCents;
    return {
      date: d,
      salesCents,
      cogsCents,
      grossProfitCents,
      expensesCents,
      netProfitCents: grossProfitCents - expensesCents,
      saleCount: salesBy.get(d)?.n ?? 0,
    };
  });
}

// ------------------------------------------------------------- monthly sales

export interface MonthSales {
  ym: string;
  label: string;
  salesCents: number;
}

/** Sales per month for the bar chart. Missing months come back as zero. */
export function monthlySales(months = 6, from: string = businessDate()): MonthSales[] {
  const keys = clampMonths(lastMonths(months, from));
  const rows = all<{ ym: string; total: number }>(
    `SELECT strftime('%Y-%m', at, '+3 hours') AS ym,
            COALESCE(SUM(total_cents), 0) AS total
       FROM sales
      WHERE status = 'completed'
        AND strftime('%Y-%m', at, '+3 hours') >= ?
        AND strftime('%Y-%m', at, '+3 hours') <= ?
      GROUP BY ym`,
    keys[0],
    keys[keys.length - 1],
  );
  const byKey = new Map(rows.map((r) => [r.ym, r.total]));
  return keys.map((ym) => ({ ym, label: monthLabel(ym), salesCents: byKey.get(ym) ?? 0 }));
}

// ---------------------------------------------------------- profit per product

export interface ProductProfit {
  item_id: number | null;
  name: string;
  units: number;
  /** Last snapshotted selling price, for reference — never the item's price now. */
  unit_price_cents: number;
  revenue_cents: number;
  cost_cents: number;
  profit_cents: number;
  margin_pct: number;
  /** True when part of the cost above is today's cost price, not the line's. */
  estimated: boolean;
  /** True when nothing at all is known about what this cost the shop. */
  uncosted: boolean;
  /**
   * How much of it went out, and in what. Null for the priced line of a recipe
   * sale, which has no item and therefore no unit of its own.
   *
   * These two are what turn "this product lost KES 668" into something anybody
   * can check: sold at so much a kilogramme, bought at so much a kilogramme.
   * Without them a negative row is an accusation with no evidence.
   */
  qty_milli: number;
  unit: "kg" | "L" | "pcs" | null;
}

/**
 * Which products actually earn.
 *
 * Both revenue and cost read only from `sale_lines`: `line_total_cents` is the
 * snapshotted price after any haggling, `cost_cents` the snapshotted cost. The
 * `items` table is deliberately not joined — doing so would let today's price
 * rewrite last month's margin.
 */
export function profitPerProduct(asked: DateRange, limit = 20): ProductProfit[] {
  // Nothing before the day the books start is ever counted; see `clampRange`.
  const range = clampRange(asked);
  const rows = all<{
    item_id: number | null;
    name: string;
    units: number;
    unit_price_cents: number;
    revenue_cents: number;
    cost_cents: number;
    estimated: number;
    uncosted: number;
    qty_milli: number;
    unit: "kg" | "L" | "pcs" | null;
  }>(
    /*
      Grouped by the PRODUCT where there is one, and only by name where there is
      not — a renamed product used to come back as two rows that neither
      reconciled with each other nor with the total, and the owner rightly read
      that as the report being wrong. The name shown is the one it was last sold
      under. Lines with no product are the priced line of a recipe sale, which
      genuinely is a thing of its own.

      `line` is the sale lines with the two halves of a mixed product put back
      together: the ingredient rows are dropped, and what they cost is moved
      onto the priced row that consumed them. See the note above LINE_COST_SQL.

      ALLOCATING TO THE CENT. One bill can carry two sizes of the same recipe —
      a 20 L and a 5 L — and then one pot of ingredient cost belongs to two
      priced rows. Splitting it by weight and rounding each share separately
      loses or gains a cent, and a product table that misses the period total by
      a cent is a product table nobody trusts twice. So each row takes the
      difference between the rounded running total and the one before it, which
      sums to the pot exactly however it divides.
    */
    `WITH scoped AS (
       SELECT sl.id, sl.sale_id, sl.item_id, sl.name_snapshot, sl.units, sl.qty_milli,
              sl.unit_price_cents, sl.line_total_cents,
              sl.formula_version_id, sl.bundle_id,
              i.canonical_unit                        AS unit,
              ${LINE_COST_SQL}                        AS cost,
              CASE WHEN ${LINE_ESTIMATED_SQL} THEN 1 ELSE 0 END AS est,
              CASE WHEN ${LINE_UNCOSTED_SQL}  THEN 1 ELSE 0 END AS unc,
              CASE WHEN ${MIX_PARENT_SQL}     THEN 1 ELSE 0 END AS is_parent,
              CASE WHEN ${MIX_PART_SQL}       THEN 1 ELSE 0 END AS is_part
         FROM sale_lines sl
         JOIN sales s ON s.id = sl.sale_id
         LEFT JOIN items i ON i.id = sl.item_id
        WHERE s.status = 'completed'
          AND date(s.at, '+3 hours') BETWEEN ? AND ?
     ),
     /*
       GOODS THAT CAME BACK, AS NEGATIVE LINES.

       Done here rather than subtracted from the finished rows because this
       table is ordered and then cut to the top twenty. Adjusting afterwards
       would rank a product by a figure it no longer has, and would drop a
       product whose only event this period was a drum coming back against
       last month's invoice — which is exactly the row the owner needs to
       see, because it is this period's loss.

       The unit count is derived from the share of the line that came back,
       not read from the return row: a return of two drums must take two off
       the count, and the quantity is the only field that always knows how
       many.
     */
     back AS (
       SELECT rl.item_id,
              sl.name_snapshot,
              sl.id                                   AS src_id,
              CASE WHEN sl.qty_milli > 0
                   THEN CAST(ROUND(1.0 * sl.units * rl.qty_milli / sl.qty_milli) AS INTEGER)
                   ELSE 0 END                         AS units,
              rl.qty_milli,
              rl.refund_cents,
              CASE WHEN rl.restock = 1 THEN rl.cost_cents ELSE 0 END AS cost_back,
              i.canonical_unit                        AS unit
         FROM return_lines rl
         JOIN returns r     ON r.id = rl.return_id
         JOIN sale_lines sl ON sl.id = rl.sale_line_id
         LEFT JOIN items i  ON i.id = rl.item_id
        WHERE date(r.at, '+3 hours') BETWEEN ? AND ?
     ),
     parent AS (SELECT * FROM scoped WHERE is_parent = 1),
     /* An unpriced recipe line only counts as an ingredient when the sale
        really does carry the mixed product it belongs to. */
     part AS (
       SELECT sc.* FROM scoped sc
        WHERE sc.is_part = 1
          AND EXISTS (SELECT 1 FROM parent p
                       WHERE p.sale_id = sc.sale_id
                         AND p.formula_version_id = sc.formula_version_id)
     ),
     pot AS (
       SELECT sale_id, formula_version_id,
              SUM(cost) AS cost, MAX(est) AS est, MAX(unc) AS unc
         FROM part GROUP BY sale_id, formula_version_id
     ),
     made AS (
       SELECT sale_id, formula_version_id, SUM(qty_milli) AS qty
         FROM parent GROUP BY sale_id, formula_version_id
     ),
     share AS (
       SELECT p.id,
              CAST(ROUND(1.0 * t.cost * SUM(p.qty_milli) OVER w / m.qty) AS INTEGER)
                - CAST(ROUND(1.0 * t.cost * (SUM(p.qty_milli) OVER w - p.qty_milli) / m.qty)
                       AS INTEGER)                    AS cost,
              t.est, t.unc
         FROM parent p
         JOIN pot  t ON t.sale_id = p.sale_id AND t.formula_version_id = p.formula_version_id
         JOIN made m ON m.sale_id = p.sale_id AND m.formula_version_id = p.formula_version_id
                    AND m.qty > 0
       WINDOW w AS (PARTITION BY p.sale_id, p.formula_version_id
                    ORDER BY p.id ROWS UNBOUNDED PRECEDING)
     ),
     line AS (
       SELECT sc.*, sc.cost AS cost_eff, sc.est AS est_eff, sc.unc AS unc_eff
         FROM scoped sc
        WHERE sc.is_parent = 0
          AND sc.id NOT IN (SELECT id FROM part)
       UNION ALL
       SELECT p.*, COALESCE(sh.cost, 0), COALESCE(sh.est, 0), COALESCE(sh.unc, 0)
         FROM parent p LEFT JOIN share sh ON sh.id = p.id
       UNION ALL
       /*
         The same nineteen columns, negated. The cost only comes back off
         where the goods did: a drum written off leaves its cost standing,
         so the product carries the loss of the stock it destroyed.

         The id is negated too, which keeps these rows out of the way of the
         name lookup below — a product still being sold is named by its most
         recent SALE, not by the last thing returned.
       */
       SELECT -b.src_id, 0, b.item_id, b.name_snapshot,
              -b.units, -b.qty_milli, 0, -b.refund_cents,
              NULL, NULL, b.unit, -b.cost_back, 0, 0, 0, 0,
              -b.cost_back, 0, 0
         FROM back b
     )
     SELECT MIN(line.item_id)                         AS item_id,
            /* Read from line, not from scoped: a product whose only
               appearance this period is a return has no scoped row to be
               named by. */
            (SELECT x.name_snapshot FROM line x
              WHERE COALESCE(x.item_id, -1) = COALESCE(line.item_id, -1)
                AND (line.item_id IS NOT NULL OR x.name_snapshot = line.name_snapshot)
              ORDER BY x.id DESC LIMIT 1)             AS name,
            COALESCE(SUM(line.units), 0)              AS units,
            COALESCE(MAX(line.unit_price_cents), 0)   AS unit_price_cents,
            COALESCE(SUM(line.line_total_cents), 0)   AS revenue_cents,
            COALESCE(SUM(line.qty_milli), 0)          AS qty_milli,
            MAX(line.unit)                            AS unit,
            COALESCE(SUM(line.cost_eff), 0)           AS cost_cents,
            MAX(line.est_eff)                         AS estimated,
            MAX(line.unc_eff)                         AS uncosted
       FROM line
      GROUP BY COALESCE(line.item_id, -1),
               CASE WHEN line.item_id IS NULL THEN line.name_snapshot ELSE '' END
      ORDER BY (COALESCE(SUM(line.line_total_cents), 0)
                - COALESCE(SUM(line.cost_eff), 0)) DESC
      LIMIT ?`,
    // scoped, then back, then the limit — in the order the ? marks appear.
    range.from,
    range.to,
    range.from,
    range.to,
    limit,
  );

  return rows.map((r) => {
    const profit = r.revenue_cents - r.cost_cents;
    return {
      ...r,
      profit_cents: profit,
      margin_pct: r.revenue_cents === 0 ? 0 : (profit / r.revenue_cents) * 100,
      estimated: r.estimated === 1,
      uncosted: r.uncosted === 1,
    };
  });
}

// ------------------------------------------------------------------ discounts

/*
  What haggling costs, and who is doing it.

  Prices at this counter are negotiated — that is how the trade works here, and
  an attendant who cannot come down loses the sale. So the point of these
  figures is not to stop it. It is to make it a number the owner can look at:
  KES 100 a kilo advertised, KES 80 agreed, and 20 a kilo is the difference
  between a good month and a flat one when it happens fifty times.

  Every one of these reads `sale_lines.list_price_cents` — the price the shop was
  ASKING at the moment of sale, snapshotted on the line. Nothing here re-joins
  to `items`, because the shelf price moves and last month's discount must not
  move with it.

  The SQL below is the same arithmetic as `lineDiscountCents` in sales.ts, said
  in the other language: the difference between what a line would have come to
  at the asking price and what it did come to, floored at zero, and zero for a
  line written before an asking price was recorded.
*/
const DISCOUNT_SQL = `
  MAX(0, CASE WHEN sl.list_price_cents <= 0 THEN 0
              WHEN sl.rate_cents > 0
              THEN CAST(ROUND(sl.list_price_cents * sl.qty_milli / 1000.0) AS INTEGER)
                     - sl.line_total_cents
              ELSE sl.list_price_cents * sl.units - sl.line_total_cents END)`;

/** Lines where a price was recorded at all — the denominator worth quoting. */
const PRICED_SQL = `sl.list_price_cents > 0`;

export interface DiscountSummary {
  /** Total let off across the range. */
  discountCents: number;
  /** What those sales would have come to at the asking price. */
  atListCents: number;
  /** Discount as a percentage of what was asked. */
  pct: number;
  /** How many lines were sold under the asking price. */
  lines: number;
  /** How many of those went below the floor, which needed an owner's PIN. */
  belowFloorLines: number;
}

export function discountSummary(asked: DateRange): DiscountSummary {
  // Nothing before the day the books start is ever counted; see `clampRange`.
  const range = clampRange(asked);
  const row = get<{ discount: number; at_list: number; n: number; below: number }>(
    `SELECT COALESCE(SUM(${DISCOUNT_SQL}), 0)                       AS discount,
            COALESCE(SUM(CASE WHEN ${PRICED_SQL}
                              THEN sl.line_total_cents + ${DISCOUNT_SQL}
                              ELSE 0 END), 0)                       AS at_list,
            COALESCE(SUM(CASE WHEN ${DISCOUNT_SQL} > 0 THEN 1 ELSE 0 END), 0) AS n,
            COALESCE(SUM(CASE WHEN ${DISCOUNT_SQL} > 0
                               AND i.floor_cents > 0
                               AND COALESCE(NULLIF(sl.rate_cents, 0), sl.unit_price_cents) < i.floor_cents
                              THEN 1 ELSE 0 END), 0)                AS below
       FROM sale_lines sl
       JOIN sales s ON s.id = sl.sale_id
       LEFT JOIN items i ON i.id = sl.item_id
      WHERE s.status = 'completed'
        AND date(s.at, '+3 hours') BETWEEN ? AND ?`,
    range.from,
    range.to,
  );

  const discountCents = row?.discount ?? 0;
  const atListCents = row?.at_list ?? 0;
  return {
    discountCents,
    atListCents,
    pct: pct(discountCents, atListCents),
    lines: row?.n ?? 0,
    belowFloorLines: row?.below ?? 0,
  };
}

export interface DiscountByPerson {
  user_id: number | null;
  user_name: string | null;
  discount_cents: number;
  at_list_cents: number;
  lines: number;
  sales: number;
}

/**
 * Who gave what away.
 *
 * Not a league table to punish anybody with — a good attendant discounts, and
 * the one who never does may simply be losing the sale instead. It is the
 * question "is this in the range I would have agreed to myself", asked of a
 * number rather than of a memory, and it is the reason the asking price is
 * snapshotted at all.
 */
export function discountsByPerson(asked: DateRange): DiscountByPerson[] {
  // Nothing before the day the books start is ever counted; see `clampRange`.
  const range = clampRange(asked);
  return all<DiscountByPerson>(
    `SELECT s.user_id                                      AS user_id,
            u.name                                         AS user_name,
            COALESCE(SUM(${DISCOUNT_SQL}), 0)              AS discount_cents,
            COALESCE(SUM(CASE WHEN ${PRICED_SQL}
                              THEN sl.line_total_cents + ${DISCOUNT_SQL}
                              ELSE 0 END), 0)              AS at_list_cents,
            COALESCE(SUM(CASE WHEN ${DISCOUNT_SQL} > 0 THEN 1 ELSE 0 END), 0) AS lines,
            COUNT(DISTINCT CASE WHEN ${DISCOUNT_SQL} > 0 THEN s.id END)       AS sales
       FROM sale_lines sl
       JOIN sales s ON s.id = sl.sale_id
       LEFT JOIN users u ON u.id = s.user_id
      WHERE s.status = 'completed'
        AND date(s.at, '+3 hours') BETWEEN ? AND ?
      GROUP BY s.user_id
     HAVING discount_cents > 0
      ORDER BY discount_cents DESC`,
    range.from,
    range.to,
  );
}

export interface DiscountByItem {
  item_id: number | null;
  name: string;
  discount_cents: number;
  at_list_cents: number;
  lines: number;
}

/**
 * Which chemicals get argued down, and by how much.
 *
 * A line that is discounted on nearly every sale is usually not a haggling
 * problem — it is a shelf price nobody believes, and the answer is to change
 * the price rather than to keep overriding it.
 */
export function discountsByItem(asked: DateRange, limit = 12): DiscountByItem[] {
  // Nothing before the day the books start is ever counted; see `clampRange`.
  const range = clampRange(asked);
  return all<DiscountByItem>(
    `SELECT sl.item_id                                     AS item_id,
            sl.name_snapshot                               AS name,
            COALESCE(SUM(${DISCOUNT_SQL}), 0)              AS discount_cents,
            COALESCE(SUM(CASE WHEN ${PRICED_SQL}
                              THEN sl.line_total_cents + ${DISCOUNT_SQL}
                              ELSE 0 END), 0)              AS at_list_cents,
            COALESCE(SUM(CASE WHEN ${DISCOUNT_SQL} > 0 THEN 1 ELSE 0 END), 0) AS lines
       FROM sale_lines sl
       JOIN sales s ON s.id = sl.sale_id
      WHERE s.status = 'completed'
        AND date(s.at, '+3 hours') BETWEEN ? AND ?
      GROUP BY sl.item_id
     HAVING discount_cents > 0
      ORDER BY discount_cents DESC
      LIMIT ?`,
    range.from,
    range.to,
    limit,
  );
}

export interface DiscountedSale {
  sale_id: number;
  at: string;
  invoice_no: string | null;
  user_name: string | null;
  customer_name: string | null;
  total_cents: number;
  discount_cents: number;
}

/** The individual bills, newest first — where a figure above turns into a name. */
export function discountedSales(asked: DateRange, limit = 30): DiscountedSale[] {
  // Nothing before the day the books start is ever counted; see `clampRange`.
  const range = clampRange(asked);
  return all<DiscountedSale>(
    `SELECT s.id                                  AS sale_id,
            s.at                                  AS at,
            s.invoice_no                          AS invoice_no,
            u.name                                AS user_name,
            c.name                                AS customer_name,
            s.total_cents                         AS total_cents,
            COALESCE(SUM(${DISCOUNT_SQL}), 0)     AS discount_cents
       FROM sale_lines sl
       JOIN sales s ON s.id = sl.sale_id
       LEFT JOIN users u ON u.id = s.user_id
       LEFT JOIN customers c ON c.id = s.customer_id
      WHERE s.status = 'completed'
        AND date(s.at, '+3 hours') BETWEEN ? AND ?
      GROUP BY s.id
     HAVING discount_cents > 0
      ORDER BY s.at DESC
      LIMIT ?`,
    range.from,
    range.to,
    limit,
  );
}

// ------------------------------------------------------------- business lines

export type BusinessLine = "Chemicals" | "Containers" | "Other";

export interface LineSplit {
  line: BusinessLine;
  revenue_cents: number;
  cost_cents: number;
  profit_cents: number;
  margin_pct: number;
}

/** `items.kind` is not money-in-history, so joining for it is safe. */
function lineOfKind(kind: string | null): BusinessLine {
  if (kind === "bulk" || kind === "pack") return "Chemicals";
  if (kind === "packaging") return "Containers";
  return "Other";
}

/**
 * The chemicals against everything else sold beside them.
 *
 * This used to split repacked chemicals from products the shop mixed and
 * bottled — two businesses sharing one till, and the owner needed to know
 * which one paid. The second business is closed: what sits beside the
 * chemicals now is the containers people carry them home in, and the question
 * is whether those are worth the shelf space. "Other" holds the last of the
 * bottled stock as it sells out.
 */
export function businessLineSplit(asked: DateRange): LineSplit[] {
  // Nothing before the day the books start is ever counted; see `clampRange`.
  const range = clampRange(asked);
  const rows = all<{ kind: string | null; revenue_cents: number; cost_cents: number }>(
    /*
      A mixed product counts as a chemical, and so does its cost.

      Its priced line is on no shelf, so `items.kind` is null for it and the
      revenue used to land in "Other" while the ingredients underneath put
      their cost in "Chemicals" — one line reading 100% margin and the other
      carrying a cost with nothing to show for it. The recipe is a chemical the
      shop makes; both halves belong on that side.

      Cost uses the same fallback as every other report, so this split adds up
      to the period total rather than quietly missing whatever was sold before
      its delivery note arrived.
    */
    `SELECT CASE WHEN ${MIX_PARENT_SQL} THEN 'bulk' ELSE i.kind END AS kind,
            COALESCE(SUM(sl.line_total_cents), 0)                   AS revenue_cents,
            COALESCE(SUM(${LINE_COST_SQL}), 0)                      AS cost_cents
       FROM sale_lines sl
       JOIN sales s ON s.id = sl.sale_id
       LEFT JOIN items i ON i.id = sl.item_id
      WHERE s.status = 'completed'
        AND date(s.at, '+3 hours') BETWEEN ? AND ?
      GROUP BY CASE WHEN ${MIX_PARENT_SQL} THEN 'bulk' ELSE i.kind END`,
    range.from,
    range.to,
  );

  const merged = new Map<BusinessLine, { revenue: number; cost: number }>();
  for (const r of rows) {
    const line = lineOfKind(r.kind);
    const acc = merged.get(line) ?? { revenue: 0, cost: 0 };
    acc.revenue += r.revenue_cents;
    acc.cost += r.cost_cents;
    merged.set(line, acc);
  }

  return [...merged.entries()]
    .map(([line, v]) => ({
      line,
      revenue_cents: v.revenue,
      cost_cents: v.cost,
      profit_cents: v.revenue - v.cost,
      margin_pct: v.revenue === 0 ? 0 : ((v.revenue - v.cost) / v.revenue) * 100,
    }))
    .sort((a, b) => b.revenue_cents - a.revenue_cents);
}

// ---------------------------------------------------------------- dead stock

export interface DeadStockRow {
  id: number;
  name: string;
  kind: string;
  canonical_unit: string;
  size_milli: number;
  qty_milli: number;
  cost_cents: number;
  last_sold_at: string | null;
  value_cents: number;
}

/**
 * Money sitting on the shelf doing nothing. Valued at cost, not at retail —
 * the question is how much cash is trapped, not what it might fetch.
 */
export function deadStock(days = 60, limit = 25): DeadStockRow[] {
  const rows = all<Omit<DeadStockRow, "value_cents">>(
    `SELECT i.id, i.name, i.kind, i.canonical_unit, i.size_milli, i.cost_cents,
            COALESCE(SUM(m.delta_milli), 0) AS qty_milli,
            (SELECT MAX(s.at)
               FROM sale_lines sl
               JOIN sales s ON s.id = sl.sale_id
              WHERE sl.item_id = i.id AND s.status = 'completed') AS last_sold_at
       FROM items i
       LEFT JOIN stock_movements m ON m.item_id = i.id
      WHERE i.active = 1 AND i.sellable = 1
      GROUP BY i.id
     HAVING qty_milli > 0
        AND (last_sold_at IS NULL OR last_sold_at < datetime('now', ?))
      ORDER BY qty_milli * i.cost_cents DESC
      LIMIT ?`,
    `-${days} days`,
    limit,
  );

  return rows.map((r) => ({
    ...r,
    // Cost is per ONE unit; stock is milli of substance. Round once, at the end.
    // Cost is per kilogram, litre or piece — see `valueAtCost`.
    value_cents: Math.round((r.qty_milli * r.cost_cents) / 1000),
  }));
}

// ----------------------------------------------------------------- shrinkage

export interface ShrinkageRow {
  ym: string;
  label: string;
  milli: number;
  value_cents: number;
}

/**
 * Stock that left without being sold.
 *
 * Stock-take corrections, and the repack losses booked while the shop still
 * broke drums down into packs. Negative values are losses. Weighing straight
 * out of the drum has no repacking step to lose anything at, so what shows here
 * from now on is the count against the book — and a gap that grows month on
 * month is the thing this report exists to catch.
 */
export function shrinkageByMonth(months = 6, from: string = businessDate()): ShrinkageRow[] {
  const keys = clampMonths(lastMonths(months, from));
  const rows = all<{ ym: string; milli: number; value_cents: number }>(
    `SELECT strftime('%Y-%m', m.at, '+3 hours') AS ym,
            COALESCE(SUM(m.delta_milli), 0)     AS milli,
            COALESCE(SUM(CAST(ROUND(1.0 * m.delta_milli * i.cost_cents / 1000) AS INTEGER)), 0)
                                                AS value_cents
       FROM stock_movements m
       JOIN items i ON i.id = m.item_id
      WHERE m.reason IN ('stocktake', 'repack_loss')
        AND strftime('%Y-%m', m.at, '+3 hours') >= ?
        AND strftime('%Y-%m', m.at, '+3 hours') <= ?
      GROUP BY ym`,
    keys[0],
    keys[keys.length - 1],
  );

  const byKey = new Map(rows.map((r) => [r.ym, r]));
  return keys
    .map((ym) => {
      const r = byKey.get(ym);
      return {
        ym,
        label: monthLabel(ym),
        milli: r?.milli ?? 0,
        value_cents: r?.value_cents ?? 0,
      };
    })
    .reverse(); // newest first — the month being questioned is at the top
}

// ----------------------------------------------------------------- CSV export

export const EXPORT_TABLES = [
  "sales",
  "sale_lines",
  "payments",
  "purchases",
  "movements",
  "stock",
  "batches",
  "customers",
  "expenses",
  // The two audit trails. Both are append-only and both get asked for by name
  // — "who dropped that price" and "who voided that sale" — so both leave the
  // app as a spreadsheet rather than only as a printed page.
  "price_changes",
  "activity",
  // Every delivery line at its landed rate per unit. The owner's pricing
  // spreadsheet: what each thing has cost, delivery by delivery, transport
  // included, in the only unit two different drums can be compared in.
  "landed",
] as const;
export type ExportTable = (typeof EXPORT_TABLES)[number];

export function isExportTable(v: string): v is ExportTable {
  return (EXPORT_TABLES as readonly string[]).includes(v);
}

/**
 * RFC 4180 escaping. A customer called "Njeri, Mama" or a note containing a
 * quote must not shift every following column — the owner opens these in Excel
 * and a silently mangled column is worse than no export at all.
 */
export function csvField(value: unknown): string {
  if (value === null || value === undefined) return "";
  const s = String(value);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function csvRow(values: unknown[]): string {
  return values.map(csvField).join(",") + "\r\n";
}

/** Cents -> plain decimal shillings. No separators, so no commas to escape. */
function kes(cents: number | null | undefined): string {
  return ((cents ?? 0) / 100).toFixed(2);
}

const EXPORT_PAGE = 500;
/** A hard ceiling so a runaway query can never exhaust the phone's memory. */
export const EXPORT_MAX_ROWS = 100_000;

interface ExportSpec {
  header: string[];
  /**
   * The timestamp a date filter applies to, e.g. "s.at".
   *
   * Absent means the table is not a record of things that happened — the shelf
   * and the customer list are both snapshots of now, and a date range over
   * either would be a claim nobody could check.
   */
  dated?: string;
  /**
   * Columns naming a person, or free text they might have named one in.
   *
   * Emptied when the export is asked for redacted — see `supportBundle`. Named
   * here beside the header so the two cannot drift: a column added to one and
   * forgotten in the other is how a phone number ends up in a file somebody
   * sends to a stranger.
   */
  personal?: string[];
  /**
   * `where` arrives already written, as "" or "date(...) BETWEEN ? AND ?", with
   * its parameters beside it. Built once in `csvChunks` rather than twelve
   * times here, because twelve copies of a date comparison is twelve chances
   * for one of them to be in UTC.
   */
  page: (limit: number, offset: number, where: string, args: unknown[]) => unknown[][];
}

const EXPORT_SPECS: Record<ExportTable, ExportSpec> = {
  sales: {
    dated: "s.at",
    personal: ["served_by", "customer", "void_reason", "note"],
    header: [
      "id", "invoice_no", "business_date", "at_nairobi", "served_by", "customer",
      "tier", "total_kes", "paid_kes", "balance_kes", "status", "void_reason", "note",
    ],
    page: (limit, offset, where, args) =>
      all<Record<string, unknown>>(
        `SELECT s.id, s.invoice_no,
                date(s.at, '+3 hours')     AS business_date,
                datetime(s.at, '+3 hours') AS at_nairobi,
                u.name AS served_by, c.name AS customer, s.tier,
                s.total_cents, s.paid_cents, s.status, s.void_reason, s.note
           FROM sales s
           LEFT JOIN users u ON u.id = s.user_id
           LEFT JOIN customers c ON c.id = s.customer_id
          ${where}
          ORDER BY s.id
          LIMIT ? OFFSET ?`,
        ...args,
        limit,
        offset,
      ).map((r: Record<string, unknown>) => [
        r.id, r.invoice_no, r.business_date, r.at_nairobi, r.served_by, r.customer, r.tier,
        kes(r.total_cents as number), kes(r.paid_cents as number),
        kes((r.total_cents as number) - (r.paid_cents as number)),
        r.status, r.void_reason, r.note,
      ]),
  },

  // An accountant reconstructing a period needs the line detail, not just sale
  // totals: what was sold, how many, at what price against what cost.
  sale_lines: {
    dated: "s.at",
    personal: [],
    header: [
      "id", "sale_id", "invoice_no", "business_date", "item", "units",
      "qty", "unit_price_kes", "line_total_kes", "cost_kes", "sale_status",
    ],
    page: (limit, offset, where, args) =>
      all<Record<string, unknown>>(
        `SELECT l.id, l.sale_id, s.invoice_no,
                date(s.at, '+3 hours') AS business_date,
                l.name_snapshot, l.units, l.qty_milli,
                l.unit_price_cents, l.line_total_cents, l.cost_cents,
                s.status AS sale_status
           FROM sale_lines l
           JOIN sales s ON s.id = l.sale_id
          ${where}
          ORDER BY l.id
          LIMIT ? OFFSET ?`,
        ...args,
        limit,
        offset,
      ).map((r: Record<string, unknown>) => [
        r.id, r.sale_id, r.invoice_no, r.business_date, r.name_snapshot, r.units,
        ((r.qty_milli as number) / 1000).toFixed(3),
        kes(r.unit_price_cents as number), kes(r.line_total_cents as number),
        kes(r.cost_cents as number), r.sale_status,
      ]),
  },

  // Every tender, with its M-Pesa code — this is what reconciles against the
  // M-Pesa statement and the cash drawer.
  payments: {
    dated: "p.at",
    personal: ["mpesa_code", "taken_by"],
    header: [
      "id", "sale_id", "invoice_no", "business_date", "at_nairobi",
      "method", "amount_kes", "mpesa_code", "taken_by",
    ],
    page: (limit, offset, where, args) =>
      all<Record<string, unknown>>(
        `SELECT p.id, p.sale_id, s.invoice_no,
                date(p.at, '+3 hours')     AS business_date,
                datetime(p.at, '+3 hours') AS at_nairobi,
                p.method, p.amount_cents, p.mpesa_code, u.name AS taken_by
           FROM payments p
           JOIN sales s ON s.id = p.sale_id
           LEFT JOIN users u ON u.id = p.user_id
          ${where}
          ORDER BY p.id
          LIMIT ? OFFSET ?`,
        ...args,
        limit,
        offset,
      ).map((r: Record<string, unknown>) => [
        r.id, r.sale_id, r.invoice_no, r.business_date, r.at_nairobi,
        r.method, kes(r.amount_cents as number), r.mpesa_code, r.taken_by,
      ]),
  },

  purchases: {
    dated: "p.at",
    personal: ["entered_by", "void_reason"],
    // A delivery that was undone stays in the export, because the record is
    // what happened and it did get typed. The last two columns are what make
    // it readable: blank means it counted, filled means it did not.
    header: [
      "line_id", "purchase_id", "business_date", "supplier", "ref", "item",
      "units", "qty", "line_cost_kes", "transport_kes", "entered_by",
      "undone_at", "void_reason",
    ],
    page: (limit, offset, where, args) =>
      all<Record<string, unknown>>(
        `SELECT l.id AS line_id, l.purchase_id,
                date(p.at, '+3 hours') AS business_date,
                sup.name AS supplier, p.ref, i.name AS item,
                l.units, l.qty_milli, l.cost_cents,
                p.transport_cents, u.name AS entered_by,
                p.voided_at, p.void_reason
           FROM purchase_lines l
           JOIN purchases p ON p.id = l.purchase_id
           LEFT JOIN suppliers sup ON sup.id = p.supplier_id
           JOIN items i ON i.id = l.item_id
           LEFT JOIN users u ON u.id = p.user_id
          ${where}
          ORDER BY l.id
          LIMIT ? OFFSET ?`,
        ...args,
        limit,
        offset,
      ).map((r: Record<string, unknown>) => [
        r.line_id, r.purchase_id, r.business_date, r.supplier, r.ref, r.item,
        r.units, ((r.qty_milli as number) / 1000).toFixed(3),
        kes(r.cost_cents as number), kes(r.transport_cents as number), r.entered_by,
        r.voided_at, r.void_reason,
      ]),
  },

  // The whole append-only ledger. This is the audit trail itself: every kilo
  // in or out, who moved it and why. The one table that proves the others.
  movements: {
    dated: "m.at",
    personal: ["by", "note"],
    header: [
      "id", "at_nairobi", "item", "kind", "delta", "reason",
      "ref_type", "ref_id", "by", "note",
    ],
    page: (limit, offset, where, args) =>
      all<Record<string, unknown>>(
        `SELECT m.id, datetime(m.at, '+3 hours') AS at_nairobi,
                i.name AS item, i.kind, m.delta_milli, m.reason,
                m.ref_type, m.ref_id, u.name AS by_name, m.note
           FROM stock_movements m
           JOIN items i ON i.id = m.item_id
           LEFT JOIN users u ON u.id = m.user_id
          ${where}
          ORDER BY m.id
          LIMIT ? OFFSET ?`,
        ...args,
        limit,
        offset,
      ).map((r: Record<string, unknown>) => [
        r.id, r.at_nairobi, r.item, r.kind,
        ((r.delta_milli as number) / 1000).toFixed(3), r.reason,
        r.ref_type, r.ref_id, r.by_name, r.note,
      ]),
  },

  stock: {
    personal: [],
    header: [
      "id", "name", "kind", "unit", "size", "unit_label", "qty", "units_on_hand",
      "cost_kes", "price_kes", "never_below_kes", "never_beyond_kes", "stock_value_kes", "active",
    ],
    page: (limit, offset) =>
      all<Record<string, unknown>>(
        `SELECT i.id, i.name, i.kind, i.canonical_unit, i.size_milli, i.unit_label,
                COALESCE(SUM(m.delta_milli), 0) AS qty_milli,
                i.cost_cents, i.price_cents, i.floor_cents, i.ceiling_cents, i.active
           FROM items i
           LEFT JOIN stock_movements m ON m.item_id = i.id
          GROUP BY i.id
          ORDER BY i.id
          LIMIT ? OFFSET ?`,
        limit,
        offset,
      ).map((r: Record<string, unknown>) => {
        const qty = r.qty_milli as number;
        const size = r.size_milli as number;
        const units = size > 0 ? qty / size : 0;
        return [
          r.id, r.name, r.kind, r.canonical_unit, (size / 1000).toFixed(3), r.unit_label,
          (qty / 1000).toFixed(3), units.toFixed(3),
          kes(r.cost_cents as number), kes(r.price_cents as number),
          kes(r.floor_cents as number), kes(r.ceiling_cents as number),
          // Cost is per kilogramme, litre or piece — never per drum. Multiplying
          // it by the number of DRUMS valued 587 kg of Ungerol at 1,263
          // shillings instead of 214,822, and the mistake is invisible unless
          // somebody adds the column up.
          kes(valueAtCost(qty, size, r.cost_cents as number)), r.active,
        ];
      }),
  },

  batches: {
    dated: "b.at",
    personal: ["made_by"],
    header: [
      "id", "at_nairobi", "batch_no", "formula", "formula_version",
      "target_litres", "actual_litres", "cost_kes", "status", "made_by",
    ],
    page: (limit, offset, where, args) =>
      all<Record<string, unknown>>(
        `SELECT b.id, datetime(b.at, '+3 hours') AS at_nairobi, b.batch_no,
                f.name AS formula, fv.version AS formula_version,
                b.target_milli, b.actual_milli, b.cost_cents, b.status, u.name AS made_by
           FROM batches b
           JOIN formula_versions fv ON fv.id = b.formula_version_id
           JOIN formulas f ON f.id = fv.formula_id
           LEFT JOIN users u ON u.id = b.user_id
          ${where}
          ORDER BY b.id
          LIMIT ? OFFSET ?`,
        ...args,
        limit,
        offset,
      ).map((r: Record<string, unknown>) => [
        r.id, r.at_nairobi, r.batch_no, r.formula, r.formula_version,
        ((r.target_milli as number) / 1000).toFixed(3),
        r.actual_milli === null ? "" : ((r.actual_milli as number) / 1000).toFixed(3),
        kes(r.cost_cents as number), r.status, r.made_by,
      ]),
  },

  customers: {
    personal: ["name", "phone"],
    header: ["id", "name", "phone", "kind", "credit_limit_kes", "balance_kes", "last_sale_date", "active"],
    page: (limit, offset) =>
      all<Record<string, unknown>>(
        `SELECT c.id, c.name, c.phone, c.kind, c.credit_limit_cents, c.active,
                COALESCE((SELECT SUM(s.total_cents - s.paid_cents)
                            FROM sales s
                           WHERE s.customer_id = c.id AND s.status = 'completed'), 0) AS balance_cents,
                (SELECT MAX(date(s.at, '+3 hours'))
                   FROM sales s
                  WHERE s.customer_id = c.id AND s.status = 'completed') AS last_sale_date
           FROM customers c
          ORDER BY c.id
          LIMIT ? OFFSET ?`,
        limit,
        offset,
      ).map((r: Record<string, unknown>) => [
        r.id, r.name, r.phone, r.kind,
        kes(r.credit_limit_cents as number), kes(r.balance_cents as number),
        r.last_sale_date, r.active,
      ]),
  },

  expenses: {
    dated: "e.at",
    personal: ["note", "entered_by"],
    header: ["id", "business_date", "at_nairobi", "category", "amount_kes", "method", "note", "entered_by"],
    page: (limit, offset, where, args) =>
      all<Record<string, unknown>>(
        `SELECT e.id,
                date(e.at, '+3 hours')     AS business_date,
                datetime(e.at, '+3 hours') AS at_nairobi,
                e.category, e.amount_cents, e.method, e.note, u.name AS entered_by
           FROM expenses e
           LEFT JOIN users u ON u.id = e.user_id
          ${where}
          ORDER BY e.id
          LIMIT ? OFFSET ?`,
        ...args,
        limit,
        offset,
      ).map((r: Record<string, unknown>) => [
        r.id, r.business_date, r.at_nairobi, r.category,
        kes(r.amount_cents as number), r.method, r.note, r.entered_by,
      ]),
  },

  // Every price that ever moved, with the name of whoever moved it and where
  // they were standing. Both prices are carried, not the difference: an
  // accountant asked "was this sold below cost in March" needs the number that
  // was in force, and a delta cannot be turned back into one.
  price_changes: {
    dated: "p.at",
    personal: ["changed_by", "note"],
    header: [
      "id", "business_date", "at_nairobi", "item", "old_price_kes", "new_price_kes",
      "change_kes", "changed_by", "where", "note",
    ],
    page: (limit, offset, where, args) =>
      all<Record<string, unknown>>(
        `SELECT p.id,
                date(p.at, '+3 hours')     AS business_date,
                datetime(p.at, '+3 hours') AS at_nairobi,
                i.name AS item, p.old_price, p.new_price,
                u.name AS changed_by, p.source, p.note
           FROM price_changes p
           LEFT JOIN items i ON i.id = p.item_id
           LEFT JOIN users u ON u.id = p.user_id
          ${where}
          ORDER BY p.id
          LIMIT ? OFFSET ?`,
        ...args,
        limit,
        offset,
      ).map((r: Record<string, unknown>) => [
        r.id, r.business_date, r.at_nairobi, r.item,
        kes(r.old_price as number), kes(r.new_price as number),
        kes((r.new_price as number) - (r.old_price as number)),
        r.changed_by, r.source, r.note,
      ]),
  },

  // What each delivery landed at, per kilo, litre or piece.
  //
  // The rate is the line's landed total over what arrived, which is the figure
  // the shop needs to decide a price and the one no spreadsheet can rebuild
  // from an invoice alone: the transport is already spread across the lines in
  // proportion to their value. Both the total and the quantity are carried so
  // the rate can be checked rather than believed.
  landed: {
    dated: "p.at",
    personal: [],
    header: [
      "purchase_id", "business_date", "at_nairobi", "item", "unit", "supplier", "ref",
      "units", "quantity", "landed_total_kes", "landed_rate_kes_per_unit",
      "cost_on_file_kes_per_unit", "asking_price_kes_per_unit",
    ],
    page: (limit, offset, where, args) =>
      all<Record<string, unknown>>(
        `SELECT pl.purchase_id,
                date(p.at, '+3 hours')     AS business_date,
                datetime(p.at, '+3 hours') AS at_nairobi,
                i.name AS item, i.canonical_unit AS unit, i.cost_cents, i.price_cents,
                s.name AS supplier, p.ref,
                pl.units, pl.qty_milli, pl.cost_cents AS landed_cents
           FROM purchase_lines pl
           JOIN purchases p ON p.id = pl.purchase_id AND p.voided_at IS NULL
           LEFT JOIN items i ON i.id = pl.item_id
           LEFT JOIN suppliers s ON s.id = p.supplier_id
          ${where}
          ORDER BY pl.id
          LIMIT ? OFFSET ?`,
        ...args,
        limit,
        offset,
      ).map((r: Record<string, unknown>) => [
        r.purchase_id, r.business_date, r.at_nairobi, r.item, r.unit, r.supplier, r.ref,
        r.units,
        ((r.qty_milli as number) / 1000).toFixed(3),
        kes(r.landed_cents as number),
        kes(Math.round(((r.landed_cents as number) * 1000) / Math.max(1, r.qty_milli as number))),
        kes(r.cost_cents as number),
        kes(r.price_cents as number),
      ]),
  },

  // The audit log. Named "activity" rather than "audit_log" because that is
  // what the screen it comes from is called, and the file lands on somebody's
  // desktop with no screen around it to explain the name.
  activity: {
    dated: "a.at",
    personal: ["who", "detail"],
    header: ["id", "business_date", "at_nairobi", "who", "action", "about", "about_id", "detail"],
    page: (limit, offset, where, args) =>
      all<Record<string, unknown>>(
        `SELECT a.id,
                date(a.at, '+3 hours')     AS business_date,
                datetime(a.at, '+3 hours') AS at_nairobi,
                u.name AS who, a.action, a.entity, a.entity_id, a.detail
           FROM audit_log a
           LEFT JOIN users u ON u.id = a.user_id
          ${where}
          ORDER BY a.id
          LIMIT ? OFFSET ?`,
        ...args,
        limit,
        offset,
      ).map((r: Record<string, unknown>) => [
        r.id, r.business_date, r.at_nairobi, r.who, r.action, r.entity, r.entity_id, r.detail,
      ]),
  },
};

/**
 * CSV for one table, a page at a time. Yielding in chunks keeps a big export
 * off the heap — the promise in the quotation is that the owner can always take
 * their data out, including on the day the phone is nearly full.
 */
/**
 * Whether a table can be asked for a slice of time at all.
 *
 * The shelf and the customer list are snapshots of now, so a date range over
 * either would be a claim nobody could check. Every other export is a record of
 * things that happened, and those can be cut to a day.
 */
/** Which columns this export empties when redacted, for a screen to name them. */
export function personalColumns(table: ExportTable): string[] {
  return EXPORT_SPECS[table].personal ?? [];
}

export function isDatedExport(table: ExportTable): boolean {
  return Boolean(EXPORT_SPECS[table].dated);
}

/**
 * The export, optionally cut to a range of business days.
 *
 * WHY IT MATTERS MORE THAN CONVENIENCE. "Send me the sales" used to mean the
 * whole history, because that was the only export there was — so answering a
 * question about one Tuesday meant handing over every sale the shop has ever
 * made. A range means the file that leaves the shop is the file the question
 * needs, and nothing else goes with it.
 *
 * The comparison is in shop time, UTC+3, like every other date in this system.
 * A day cut any other way would hold a nine-o'clock sale the dashboard counts
 * on the day before.
 */
export interface ExportOptions {
  /**
   * Empty the columns that name a person.
   *
   * For a file leaving the shop to somebody who is helping with the figures.
   * The figures are the whole point and the names are none of their business —
   * and unlike a promise to be careful, a column emptied at the source cannot
   * be forgotten on the day somebody is in a hurry.
   */
  redact?: boolean;
}

function* csvChunks(
  table: ExportTable,
  range?: DateRange | null,
  opts: ExportOptions = {},
): Generator<string> {
  const spec = EXPORT_SPECS[table];
  yield csvRow(spec.header);

  const blank = opts.redact
    ? (spec.personal ?? []).map((c) => spec.header.indexOf(c)).filter((i) => i >= 0)
    : [];

  const where =
    range && spec.dated ? `WHERE date(${spec.dated}, '+3 hours') BETWEEN ? AND ?` : "";
  const args: unknown[] = where ? [range!.from, range!.to] : [];

  let offset = 0;
  for (;;) {
    const rows = spec.page(EXPORT_PAGE, offset, where, args);
    if (rows.length === 0) return;
    for (const r of rows) for (const i of blank) r[i] = "";
    yield rows.map(csvRow).join("");
    offset += rows.length;
    if (rows.length < EXPORT_PAGE || offset >= EXPORT_MAX_ROWS) return;
  }
}

/** The whole CSV as one string. Used by tests; the route streams instead. */
export function csvText(
  table: ExportTable,
  range?: DateRange | null,
  opts: ExportOptions = {},
): string {
  let out = "";
  for (const chunk of csvChunks(table, range, opts)) out += chunk;
  return out;
}

export function csvStream(
  table: ExportTable,
  range?: DateRange | null,
  opts: ExportOptions = {},
): ReadableStream<Uint8Array> {
  const chunks = csvChunks(table, range, opts);
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks.next();
      if (next.done) controller.close();
      else controller.enqueue(encoder.encode(next.value));
    },
  });
}
