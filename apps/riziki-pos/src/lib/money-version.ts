/**
 * A few bytes that say whether anything chargeable has moved.
 *
 * Lives in lib rather than beside the route because the layout stamps every
 * page with it, the route serves it, and a test has to be able to call it
 * without Next's request machinery coming along.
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
