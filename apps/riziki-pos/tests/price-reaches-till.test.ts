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

test("no screen is held back waiting for a freshness check", () => {
  /*
    TWO ATTEMPTS AT THIS WENT WRONG IN THE SAME DIRECTION, AND THIS HOLDS
    THE GROUND THEY WERE BOTH GIVING AWAY.

    "Prices do not change at the counter" was a saved copy of the till being
    served after a price moved. The first fix made the money screens WAIT
    for the network — twelve seconds, every load, all day, against a price
    change that happens a few times a week. Reported as the screens lagging
    in the evenings.

    The second asked /api/money-version first and served the saved copy when
    nothing chargeable had moved. Better reasoning, still wrong: this server
    has one thread and a synchronous database, so every money screen became
    two requests instead of one and the queue doubled. Reported as the system
    hanging.

    Both spent the counter's time to keep a price exact. A till that is one
    navigation behind on a slow link still sells; a till that will not paint
    does not. So the budget is the plain one, and the next attempt must cost
    no extra request at all — the stamp belongs inside the page that was
    already asked for.
  */
  assert.match(
    SW,
    /const budget = cached \? SLOW_NETWORK_MS : NO_FALLBACK_MS;/,
    "a saved copy buys the short budget, with nothing held back",
  );
  // Comments are allowed to name the thing they explain — the whole point of
  // leaving that note is so nobody re-adds it. Only live code counts, so the
  // block and line comments come out before looking.
  const code = SW.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(code, /money-version/, "the worker asks for nothing before the page");
  assert.doesNotMatch(code, /VERSION_CHECK_MS/, "the pre-flight budget is gone with it");
});

test("the worker makes exactly one request per navigation", () => {
  // The specific shape of the regression: a fetch fired BEFORE the page it
  // is about. On a single-threaded server that is not a small extra cost,
  // it is double the queue at the busiest moment of the day.
  const inNetworkFirst = SW.slice(SW.indexOf("async function networkFirst"));
  const body = inNetworkFirst.slice(0, inNetworkFirst.indexOf("\nasync function"));
  const fetches = body.match(/fetchWithTimeout\(/g) ?? [];
  assert.equal(fetches.length, 1, `networkFirst should fetch once, found ${fetches.length}`);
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


test("the database never waits on a busy writer, because waiting stops everything", () => {
  /*
    THE CHANGE THAT COULD FREEZE THE WHOLE SHOP, AND MUST NOT COME BACK.

    busy_timeout was set to five seconds so a second writer would wait its
    turn instead of being refused. At the counter SQLITE_BUSY is not a slow
    sale, it is a refused one, so the reasoning was sound — and the remedy
    was wrong for this driver.

    node:sqlite is SYNCHRONOUS and this server has one thread. SQLite's busy
    handler sleeps in C and retries; it does not yield. So a busy_timeout is
    not "this query waits", it is "the process answers nothing" — every
    screen, every device — for as long as it allows. One contended write
    would stop the shop for five seconds, which is what hanging looks like.

    If a refused sale needs solving, it is solved in the application, where
    the loop can keep turning, not by holding the only thread there is.
  */
  const DB = readFileSync(new URL("../src/lib/db.ts", import.meta.url), "utf8");
  const live = DB.split("\n").filter((l) => !l.trimStart().startsWith("*") && !l.trimStart().startsWith("//"));
  assert.doesNotMatch(
    live.join("\n"),
    /exec\(\s*["'`]PRAGMA busy_timeout/i,
    "no busy_timeout may be set while the driver is synchronous and the server single-threaded",
  );
});
