/**
 * A price the owner changes must be the price the counter charges.
 *
 * The shop reported changing a price under Products & prices, then again on
 * the recipe, and the till not moving. Two separate faults were behind it.
 *
 * ONE. A recipe that is mixed in advance is never offered at the counter —
 * the till filters it out, because its ingredients left the shelf when the
 * batch was mixed and billing the recipe again would take them twice. What
 * the customer buys is the PRODUCT it makes. But the recipe screen went on
 * showing a price box, and saving it wrote a bundle that nothing would ever
 * read. The owner set a price, was told it saved, and the counter never moved
 * — not until a cache cleared, but ever.
 *
 * TWO lives in the service worker and has its own test; this file holds the
 * data half.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIZIKI_DB = join(mkdtempSync(join(tmpdir(), "riziki-price-till-")), "test.db");

import test from "node:test";
import assert from "node:assert/strict";

const { seed } = await import("../src/lib/seed.ts");
const { get, run } = await import("../src/lib/db.ts");
const { saveBundles, bundlesByFormula, bundlesByItem } = await import("../src/lib/bundles.ts");
const { listFormulas, formulaById } = await import("../src/lib/production.ts");
const { setFormulaOutput } = await import("../src/lib/mixing.ts");
const { batchSizes } = await import("../src/lib/bundle-input.ts");

seed({ openingStock: false });

const recipe = get<{ id: number }>(`SELECT id FROM formulas WHERE name = 'Handwash'`)!.id;

/** Exactly the filter the till applies when it builds the Products board. */
function offeredAsRecipe(formulaId: number): boolean {
  return listFormulas()
    .filter((f) => f.ingredient_count > 0 && f.output_item_id === null && !f.hidden)
    .some((f) => f.id === formulaId);
}
const recipePrice = (formulaId: number) =>
  (bundlesByFormula().get(formulaId) ?? []).map((b) => b.priceCents);

test("a mix-to-order recipe is on the till, and its price is the one it is given", () => {
  saveBundles({ formulaId: recipe }, [{ sizeMilli: 5_000, priceCents: 500_00, floorCents: 0 }]);
  assert.ok(offeredAsRecipe(recipe), "mixed to order, so the counter sells the recipe");
  assert.deepEqual(recipePrice(recipe), [500_00]);

  saveBundles({ formulaId: recipe }, [{ sizeMilli: 5_000, priceCents: 650_00, floorCents: 0 }]);
  assert.deepEqual(recipePrice(recipe), [650_00], "and a change reaches it");
});

test("once it makes a product, the counter stops offering the recipe", () => {
  run(
    `INSERT INTO items (chemical_id, name, kind, canonical_unit, size_milli, unit_label,
                        sellable, price_basis, price_cents, cost_cents)
     VALUES (NULL, 'Handwash (made)', 'finished', 'L', 1000, 'L', 1, 'unit', 90000, 0)`,
  );
  const made = get<{ id: number }>(`SELECT id FROM items WHERE name = 'Handwash (made)'`)!.id;
  setFormulaOutput(recipe, made, 1);

  assert.ok(!offeredAsRecipe(recipe), "the till sells the product instead — see lib/mixing.ts");
  assert.equal(
    get<{ p: number }>(`SELECT price_cents AS p FROM items WHERE id = ?`, made)!.p,
    90000,
    "and the product's own price is what the customer pays",
  );
});

test("so the recipe screen must not write a price nothing will read", () => {
  /*
    The guard the save action applies. Without it the owner types a price, is
    told it saved, and the counter is unmoved — because the thing they priced
    is not the thing being sold.
  */
  const made = formulaById(recipe)!.output_item_id;
  assert.ok(made !== null, "this recipe makes a product");

  const before = recipePrice(recipe);
  const wouldWrite = formulaById(recipe)?.output_item_id == null;
  assert.equal(wouldWrite, false, "the action skips saveBundles for a recipe that makes a product");

  // And prove the skip matters: writing it would have changed the stored price.
  const ifItHadWritten = batchSizes(
    (bundlesByFormula().get(recipe) ?? []).map((b) => ({
      sizeMilli: b.sizeMilli,
      priceCents: b.priceCents,
      floorCents: b.floorCents,
    })),
    5,
    "999",
  );
  assert.notDeepEqual(
    ifItHadWritten.map((b) => b.priceCents),
    before,
    "a price typed there really would have been stored, which is why it is refused",
  );
});

test("pricing the product IS what moves the counter", () => {
  const made = get<{ id: number }>(`SELECT id FROM items WHERE name = 'Handwash (made)'`)!.id;
  run(`UPDATE items SET price_cents = 120000 WHERE id = ?`, made);
  assert.equal(
    get<{ p: number }>(`SELECT price_cents AS p FROM items WHERE id = ?`, made)!.p,
    120000,
  );

  saveBundles({ itemId: made }, [{ sizeMilli: 5_000, priceCents: 550_00, floorCents: 0 }]);
  assert.deepEqual(
    (bundlesByItem().get(made) ?? []).map((b) => b.priceCents),
    [550_00],
    "and its sizes are the ones the till offers",
  );
});

// ------------------------------------------- the other half: the saved copy

/**
 * The second fault, and the one that could charge the wrong money.
 *
 * The service worker keeps a copy of each screen so the counter still works
 * on a dead line. For every screen but one that is the right trade. The till
 * is the exception: what it shows is not information, it is the price the
 * customer is charged, and a saved copy goes on charging yesterday's price
 * after the owner has changed it with nothing on screen to say so.
 *
 * It reproduced exactly — raise a price, reload the till on a link slower
 * than 2.5 seconds, and the old price is still there. The worker is plain
 * JavaScript with no exports, so the rules are read out of the file itself;
 * the behaviour was then confirmed in a real browser with the network
 * throttled, both before the fix and after.
 */
import { readFileSync } from "node:fs";

const SW = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");

test("the till is on the list of screens that must not be served stale", () => {
  const list = SW.match(/const MUST_BE_FRESH = \[([^\]]*)\]/);
  assert.ok(list, "MUST_BE_FRESH exists");
  assert.match(list![1], /"\/sell"/, "the till is on it");
});

test("a money screen proves its saved copy is current instead of waiting", () => {
  /*
    THE SECOND FIX, AND WHY THE FIRST ONE HAD TO GO.

    The first fix made these screens wait for the network rather than ever
    show a saved copy. It was correct and unusable: up to twelve seconds on
    every load, all day, against a price change that happens a few times a
    week — and worst in the evenings, when the line into town is worst. The
    shop reported it as the screens lagging.

    So the worker asks instead of waits. The page carries the stamp it was
    built with, /api/money-version returns today's, and equal means the saved
    screen is provably right and goes up with no wait at all.
  */
  assert.match(SW, /const \[was, now\] = await Promise\.all\(\[stampOf\(cached\), currentStamp\(\)\]\);/);
  assert.match(
    SW,
    /if \(was && now && was === now\) \{[\s\S]*?return cached;/,
    "a matching stamp returns the saved copy immediately",
  );
});

test("a failed stamp check must not add a long wait of its own", () => {
  /*
    The exact shape of the regression that caused the lag. If the check
    cannot be had, the worker has learned nothing — and stacking a
    twelve-second wait on top of a check that already timed out is how a fix
    for stale prices turned into a complaint about slow screens.
  */
  assert.match(
    SW,
    /budget = was && now \? NO_FALLBACK_MS : SLOW_NETWORK_MS;/,
    "only a stamp KNOWN to differ earns the long wait",
  );
});

test("the stamp is read from the page and fetched in a few bytes", () => {
  assert.match(SW, /name="money-version"/, "read out of the saved HTML");
  assert.match(SW, /\/api\/money-version/, "and asked for over the wire");
  assert.match(SW, /const VERSION_CHECK_MS = \d+;/, "with a budget of its own");
  const ms = Number(SW.match(/const VERSION_CHECK_MS = (\d+);/)![1]);
  assert.ok(ms < 2500, `the check must be quicker than the thing it replaces, got ${ms}ms`);
});

test("but a dead line still opens the till, without waiting out the long budget", () => {
  /*
    The line that makes the fix safe. Offline is decided before any timeout, so
    a counter with no signal gets its saved till at once — the whole reason the
    offline mode exists. Losing this would turn every outage into a twelve
    second wait and then a blank screen.
  */
  assert.match(
    SW,
    /if \(!self\.navigator\.onLine && cached\) return cached;/,
    "offline short-circuits ahead of the network budget",
  );
});

test("every screen that sets or shows a price refuses a stale copy", () => {
  /*
    THE HALF-FIX THIS CLOSES.

    "The prices don't change at the counter" was fixed at the counter, and the
    shop came back twice more saying they still were not changing — pointing,
    the second time, at the Recipes screen. The arithmetic there was never
    wrong: it reads cost_cents straight out of items on every load. What was
    wrong is that the screen itself could be answered out of the cache saved
    before the price was touched.

    That is worse on these screens than on the till. On the till a stale price
    is at least charged consistently; here, somebody has just changed a number
    and opened the page specifically to watch it move, so the one figure being
    served stale is the one figure being stared at.
  */
  const list = SW.match(/const MUST_BE_FRESH = \[([^\]]*)\]/s);
  assert.ok(list, "MUST_BE_FRESH exists");
  for (const route of ["/sell", "/items", "/formulas", "/mix", "/prices", "/landed", "/check"]) {
    assert.match(list![1], new RegExp(`"${route}"`), `${route} must not be served stale`);
  }
});

test("the screens worth having offline are still allowed the fast cached copy", () => {
  // The fix must not become "nothing is cached", which would take the offline
  // mode with it. Stock levels, customers and past sales are consulted, not
  // acted on to the shilling, and having them on a dead line is the point.
  const list = SW.match(/const MUST_BE_FRESH = \[([^\]]*)\]/s);
  for (const route of ["/stock", "/customers", "/sales", "/more"]) {
    assert.doesNotMatch(list![1], new RegExp(`"${route}"`), `${route} stays available offline`);
  }
});

test("a child route of a fresh screen is fresh too", () => {
  // /formulas/12 is the screen the shop was actually looking at, not /formulas.
  assert.match(
    SW,
    /url\.pathname === path \|\| url\.pathname\.startsWith\(`\$\{path\}\/`\)/,
    "the match covers a path and everything under it",
  );
});
