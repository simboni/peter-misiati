/**
 * A few bytes that say whether anything chargeable has moved.
 *
 * NOTHING CALLS THIS TODAY, AND IT IS KEPT ON PURPOSE.
 *
 * It was served from /api/money-version so the service worker could ask,
 * before each money screen, whether anything chargeable had moved — and show
 * the saved copy at once when nothing had. The idea is right; the placement
 * was wrong. This server has one thread and a synchronous database, so that
 * pre-flight made every money screen two requests instead of one and doubled
 * the queue at the busiest hour. The shop reported the system hanging and it
 * was reverted.
 *
 * The function survives, with its tests, because the next attempt needs it:
 * the stamp belongs INSIDE the page the counter already asked for, compared
 * on the following navigation, costing no request at all. Deleting it would
 * only mean writing it again.
 *
 * THE VERSION IS A CHECKSUM, NOT A CLOCK. Counting the rows and summing the
 * money columns changes whenever any price or cost does, costs one scan of
 * about a hundred rows, and needs no new column, no trigger and no
 * bookkeeping that could fall out of step with the thing it describes. Two
 * different sets of prices could in principle sum alike; that costs one stale
 * screen until the next load, against a column somewhere that somebody
 * forgets to update — which is the failure this whole area is already full of.
 */
import { get } from "./db.ts";

export function moneyVersion(): string {
  const items = get<{ n: number; p: number; c: number }>(
    `SELECT COUNT(*) AS n, COALESCE(SUM(price_cents), 0) AS p, COALESCE(SUM(cost_cents), 0) AS c
       FROM items WHERE active = 1`,
  );
  const bundles = get<{ n: number; p: number }>(
    `SELECT COUNT(*) AS n, COALESCE(SUM(price_cents), 0) AS p FROM bundles WHERE active = 1`,
  );
  return `${items?.n ?? 0}.${items?.p ?? 0}.${items?.c ?? 0}-${bundles?.n ?? 0}.${bundles?.p ?? 0}`;
}
