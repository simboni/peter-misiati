/**
 * Selling past zero, and the debt that leaves behind.
 *
 * The shop runs out of Ungerol on a Tuesday, fetches twenty kilos from the yard
 * next door, sells it, and puts it back when the lorry comes. Two things have
 * to be true for that to be worth building: the till must let it through only
 * as far as the owner said it may, and the delivery must settle it without
 * anybody reconciling anything.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.RIZIKI_DB = join(mkdtempSync(join(tmpdir(), "borrow-")), "t.db");

import test from "node:test";
import assert from "node:assert/strict";
const { seed } = await import("../src/lib/seed.ts");
const { get, run, stockOf } = await import("../src/lib/db.ts");
const { createProduct } = await import("../src/lib/catalog.ts");
const { recordSale, SaleError } = await import("../src/lib/sales.ts");
const { borrowed, allowanceOf, sellableMilli, oversellPolicy, setOversellPolicy } = await import(
  "../src/lib/borrowing.ts"
);

seed();
const OWNER = 1;

/*
  The shop's own rule comes first, because everything below is about it.

  These tests were written when the allowance was per item and the shop had no
  general rule at all. That rule now ships switched ON, so the per-item half is
  tested with it deliberately OFF — otherwise "refuses past the shelf" would be
  testing the default rather than the allowance — and the general half gets
  tests of its own at the end.
*/
setOversellPolicy({ all: false, capMilli: 0 }, OWNER);

const ungerol = createProduct({
  name: "Ungerol Thickener",
  unit: "kg",
  containerValue: 25,
  containerLabel: "drum",
  price: 440,
  floor: 0,
  ceiling: 0,
  aliases: "",
  byUserId: OWNER,
});
run(
  `INSERT INTO stock_movements (item_id, delta_milli, reason, user_id)
   VALUES (?, 10000, 'purchase', ?)`,
  ungerol,
  OWNER,
);

const sell = (qtyMilli: number, rateCents: number) =>
  recordSale({
    clientUuid: `b-${Math.random().toString(36).slice(2)}`,
    lines: [{ itemId: ungerol, units: 1, qtyMilli, unitPriceCents: rateCents }],
    tenders: [{ method: "cash", amountCents: Math.round((rateCents * qtyMilli) / 1000) }],
    userId: OWNER,
    tier: "retail",
  } as never);

test("with no allowance, the till refuses past the shelf — as it always has", () => {
  assert.equal(allowanceOf({ id: ungerol }), 0);
  assert.throws(
    () => sell(15_000, 44_000),
    (e: Error) => e instanceof SaleError && /10 kg .* left/.test(e.message),
  );
  assert.equal(stockOf(ungerol), 10_000, "and nothing moved");
});

test("an allowance lets the shop fetch from next door and sell it", () => {
  run(`UPDATE items SET oversell_milli = 20000 WHERE id = ?`, ungerol);
  const item = get<{ id: number; oversell_milli: number }>(
    `SELECT id, oversell_milli FROM items WHERE id = ?`,
    ungerol,
  )!;
  assert.equal(allowanceOf(item), 20_000);
  assert.equal(sellableMilli(item, stockOf(ungerol)), 30_000, "10 on the shelf, 20 next door");

  sell(15_000, 44_000);
  assert.equal(stockOf(ungerol), -5_000, "five kilos are owed next door");
});

test("what is owed shows up as a debt to walk over with", () => {
  const list = borrowed();
  const row = list.find((b) => b.itemId === ungerol);
  assert.ok(row, "it is on the list");
  assert.equal(row!.owedMilli, 5_000);
  assert.equal(row!.roomLeftMilli, 15_000, "and there is still room for fifteen more");
});

test("it refuses once the shop has fetched as much as it said it would", () => {
  assert.throws(
    () => sell(16_000, 44_000),
    (e: Error) =>
      e instanceof SaleError &&
      /already owed next door/.test(e.message) &&
      /past the 20 kg it may be sold short by/.test(e.message),
  );
  assert.equal(stockOf(ungerol), -5_000, "and the debt did not grow");
});

test("the delivery settles it, with nothing to reconcile", () => {
  run(
    `INSERT INTO stock_movements (item_id, delta_milli, reason, user_id, note)
     VALUES (?, 80000, 'purchase', ?, 'the lorry came')`,
    ungerol,
    OWNER,
  );
  assert.equal(stockOf(ungerol), 75_000, "minus five plus eighty — it balances itself");
  assert.ok(
    !borrowed().some((b) => b.itemId === ungerol),
    "and it is off the list of what is owed",
  );
});

test("an item nobody has borrowed against never appears on that list", () => {
  const plain = createProduct({
    name: "Sodium Tripolyphosphate",
    unit: "kg",
    containerValue: 25,
    containerLabel: "bag",
    price: 300,
    floor: 0,
    ceiling: 0,
    aliases: "",
    byUserId: OWNER,
  });
  assert.ok(!borrowed().some((b) => b.itemId === plain));
});

// ------------------------------------------------- the shop's general rule

test("the rule ships switched on, covering everything with no number of its own", () => {
  const fresh = createProduct({
    name: "Caustic Soda Flakes",
    unit: "kg",
    containerValue: 25,
    containerLabel: "bag",
    price: 300,
    floor: 0,
    ceiling: 0,
    aliases: "",
    byUserId: OWNER,
  });
  run(
    `INSERT INTO stock_movements (item_id, delta_milli, reason, user_id)
     VALUES (?, 5000, 'purchase', ?)`,
    fresh,
    OWNER,
  );

  setOversellPolicy({ all: true, capMilli: 0 }, OWNER);
  const item = get<{ id: number; oversell_milli: number }>(
    `SELECT id, oversell_milli FROM items WHERE id = ?`,
    fresh,
  )!;
  assert.equal(item.oversell_milli, 0, "nobody gave this one an allowance");
  assert.equal(allowanceOf(item), Number.POSITIVE_INFINITY, "the shop's rule covers it anyway");

  recordSale({
    clientUuid: `g-${Math.random().toString(36).slice(2)}`,
    lines: [{ itemId: fresh, units: 1, qtyMilli: 12_000, unitPriceCents: 30_000 }],
    tenders: [{ method: "cash", amountCents: 360_000 }],
    userId: OWNER,
    tier: "retail",
  } as never);

  assert.equal(stockOf(fresh), -7_000, "seven kilos fetched from next door");
  const row = borrowed().find((b) => b.itemId === fresh)!;
  assert.equal(row.owedMilli, 7_000);
  assert.equal(row.roomLeftMilli, null, "no limit was named, so there is no figure to give");
});

test("a limit on the general rule is enforced, and an item's own allowance beats it", () => {
  setOversellPolicy({ all: true, capMilli: 2_000 }, OWNER);
  assert.equal(oversellPolicy().capMilli, 2_000);

  // Nothing of its own: it gets the shop's two kilogrammes.
  assert.equal(allowanceOf({ id: -1 }), 2_000);
  // Its own twenty is more generous than the shop's two, so its own stands.
  assert.equal(allowanceOf({ id: -1, oversell_milli: 20_000 }), 20_000);

  setOversellPolicy({ all: false, capMilli: 0 }, OWNER);
  assert.equal(allowanceOf({ id: -1 }), 0, "and switched off, nothing may go past zero");
  assert.equal(
    allowanceOf({ id: -1, oversell_milli: 20_000 }),
    20_000,
    "except what was given a number by hand",
  );

  // Put it back the way the shop runs.
  setOversellPolicy({ all: true, capMilli: 0 }, OWNER);
});

test("a bundle of a packed product can be fetched from next door too", () => {
  /*
    REPORTED BY THE SHOP: "a 20 kg bundle of Ufacid, if it is depleted and we
    have to borrow from another store, there is no way to sell it through the
    system" — and borrowing was working, but only on things not sold as a
    bundle.

    The server was never the problem: it divides the allowance by the size and
    sells whole borrowed containers. The till's size chip disabled itself the
    moment nothing was standing filled, so the question could not be asked.
    This test holds the server half, so the chip and the sale cannot drift
    apart: it must ACCEPT a bundle with nothing filled and nothing on the
    shelf, and the shortfall must land in the ledger as a negative, which is
    the debt to the shop next door and settles itself on the next delivery.
  */
  setOversellPolicy({ all: true, capMilli: 0 }, OWNER);

  const acid = createProduct({
    name: "Ufacid Borrowed Bundle",
    unit: "kg",
    containerValue: 20,
    containerLabel: "jerrican",
    price: 400,
    floor: 0,
    ceiling: 0,
    aliases: "",
    byUserId: OWNER,
  });
  run(`UPDATE items SET packed = 1 WHERE id = ?`, acid);
  run(`INSERT INTO bundles (item_id, size_milli, price_cents) VALUES (?, 20000, 760000)`, acid);
  const bundle = get<{ id: number }>(`SELECT id FROM bundles WHERE item_id = ?`, acid)!.id;

  // Nothing on the shelf and nothing poured: the exact situation reported.
  assert.equal(stockOf(acid), 0, "the shelf is empty");

  const sale = recordSale({
    clientUuid: "borrowed-bundle-1",
    userId: OWNER,
    tier: "retail",
    lines: [{ itemId: acid, bundleId: bundle, units: 1, unitPriceCents: 760000 }],
    tenders: [{ method: "cash", amountCents: 760000 }],
  });
  assert.ok(sale.saleId > 0, "the sale went through rather than being refused");

  assert.equal(stockOf(acid), -20_000, "and the shop is twenty kilos short, on the record");

  // The whole point of modelling it as a negative: a delivery settles it with
  // nobody reconciling anything.
  run(
    `INSERT INTO stock_movements (item_id, delta_milli, reason, user_id) VALUES (?, 200000, 'purchase', ?)`,
    acid,
    OWNER,
  );
  assert.equal(stockOf(acid), 180_000, "the refill pays back what was borrowed");
});

test("and it is still refused when the shop has not allowed borrowing", () => {
  // The permission must still mean something. With the rule off and no
  // allowance of its own, a bundle with nothing filled is a refusal.
  setOversellPolicy({ all: false, capMilli: 0 }, OWNER);

  const strict = createProduct({
    name: "Strict Bundle Product",
    unit: "kg",
    containerValue: 20,
    containerLabel: "jerrican",
    price: 400,
    floor: 0,
    ceiling: 0,
    aliases: "",
    byUserId: OWNER,
  });
  run(`UPDATE items SET packed = 1 WHERE id = ?`, strict);
  run(`INSERT INTO bundles (item_id, size_milli, price_cents) VALUES (?, 20000, 760000)`, strict);
  const b = get<{ id: number }>(`SELECT id FROM bundles WHERE item_id = ?`, strict)!.id;

  assert.throws(
    () =>
      recordSale({
        clientUuid: "strict-bundle-1",
        userId: OWNER,
        tier: "retail",
        lines: [{ itemId: strict, bundleId: b, units: 1, unitPriceCents: 760000 }],
        tenders: [{ method: "cash", amountCents: 760000 }],
      }),
    SaleError,
  );

  setOversellPolicy({ all: true, capMilli: 0 }, OWNER);
});

test("a container bigger than the allowance says so, instead of blaming the shelf", () => {
  /*
    REPORTED BY THE SHOP: borrowing works for one product and not for Ungerol.

    The allowance is a weight and a bundle is a whole container, so what can
    be fetched is floor(allowance / size). A 50 kg allowance against a 170 kg
    drum is floor(0.29) = ZERO — that drum can never be fetched while the
    shop's limit is under 170 kg, while 20 kg containers divide cleanly and
    nobody notices anything wrong.

    Refusing is arguably right: one drum would put the shop 170 kg past zero
    and the owner said 50. What was NOT right is that the message talked
    about how many were standing filled, so the counter had no way to learn
    that the thing in the way was a number in Settings.
  */
  setOversellPolicy({ all: true, capMilli: 50_000 }, OWNER);

  const drum = createProduct({
    name: "Oversize Drum Product",
    unit: "kg",
    containerValue: 170,
    containerLabel: "drum",
    price: 400,
    floor: 0,
    ceiling: 0,
    aliases: "",
    byUserId: OWNER,
  });
  run(`UPDATE items SET packed = 1 WHERE id = ?`, drum);
  run(`INSERT INTO bundles (item_id, size_milli, price_cents) VALUES (?, 170000, 6800000)`, drum);
  const bundle = get<{ id: number }>(`SELECT id FROM bundles WHERE item_id = ?`, drum)!.id;

  let message = "";
  assert.throws(
    () =>
      recordSale({
        clientUuid: "oversize-drum-1",
        userId: OWNER,
        tier: "retail",
        lines: [{ itemId: drum, bundleId: bundle, units: 1, unitPriceCents: 6800000 }],
        tenders: [{ method: "cash", amountCents: 6800000 }],
      }),
    (e: unknown) => {
      message = e instanceof SaleError ? e.message : String(e);
      return e instanceof SaleError;
    },
  );

  assert.match(message, /only allows 50 kg past zero/, `names the real limit: ${message}`);
  assert.match(message, /less than one of them/, "and says why that stops a whole container");
  assert.match(message, /Users & settings/, "and where to change it");

  // Raise it above one container and the same sale goes through.
  setOversellPolicy({ all: true, capMilli: 200_000 }, OWNER);
  const sale = recordSale({
    clientUuid: "oversize-drum-2",
    userId: OWNER,
    tier: "retail",
    lines: [{ itemId: drum, bundleId: bundle, units: 1, unitPriceCents: 6800000 }],
    tenders: [{ method: "cash", amountCents: 6800000 }],
  });
  assert.ok(sale.saleId > 0, "with room for one drum, it sells");
  assert.equal(stockOf(drum), -170_000, "and the debt is on the ledger in kilogrammes");

  setOversellPolicy({ all: true, capMilli: 0 }, OWNER);
});

/**
 * THE SWITCH HAS TO MEAN THE SAME THING FOR THE WHOLE CATALOGUE.
 *
 * It did not. Everything weighed out of a drum was checked against the shop's
 * rule; everything sold as a sealed container walked straight past, because
 * that branch of the till had no stock check in it at all. Set to "refuse it",
 * the counter refused a scoop of Ungerol and in the same breath sold five bags
 * of salt off a shelf holding two.
 *
 * The owner did not report it as a missing check on packed goods. He reported
 * it as the setting not working, which is exactly what it looks like from the
 * floor when a rule holds for half the shelves.
 */
function packedItem(name: string, sizeMilli: number, onHandMilli: number): number {
  run(
    `INSERT INTO items (chemical_id, name, kind, canonical_unit, size_milli, unit_label,
                        sellable, price_basis, price_cents, cost_cents)
     VALUES (NULL, ?, 'bulk', 'kg', ?, 'bag', 1, 'pack', 100000, 60000)`,
    name,
    sizeMilli,
  );
  const id = get<{ id: number }>(`SELECT id FROM items WHERE name = ?`, name)!.id;
  run(
    `INSERT INTO stock_movements (item_id, delta_milli, reason, user_id) VALUES (?, ?, 'opening', ?)`,
    id,
    onHandMilli,
    OWNER,
  );
  return id;
}

const sellBags = (itemId: number, bags: number, uuid: string) =>
  recordSale({
    clientUuid: uuid,
    userId: OWNER,
    tier: "retail",
    lines: [{ itemId, units: bags, unitPriceCents: 100000 }],
    tenders: [{ method: "cash", amountCents: 100000 * bags }],
  });

test("with the rule off, a sealed container is refused past the shelf", () => {
  setOversellPolicy({ all: false, capMilli: 0 }, OWNER);
  const salt = packedItem("SWITCH SALT A", 25_000, 50_000); // two 25 kg bags

  assert.throws(
    () => sellBags(salt, 5, "switch-a"),
    (e: unknown) => e instanceof SaleError && e.code === "not_enough_stock",
    "five bags off a shelf holding two must be refused, the same as a scoop would be",
  );
  assert.equal(stockOf(salt), 50_000, "and nothing moved");

  // What IS there still sells.
  sellBags(salt, 2, "switch-a-ok");
  assert.equal(stockOf(salt), 0);
});

test("with the rule on, the same container sells and the shortfall is owed", () => {
  setOversellPolicy({ all: true, capMilli: 0 }, OWNER);
  const salt = packedItem("SWITCH SALT B", 25_000, 50_000);

  sellBags(salt, 5, "switch-b");
  assert.equal(stockOf(salt), -75_000, "three bags' worth is owed next door");
});

test("the shop's limit stops a packed sale at the same place a weighed one stops", () => {
  // 50 kg of room past zero: two bags on the shelf plus two more is 100 kg,
  // which is 50 past zero and allowed; a fifth bag is 75 past and is not.
  setOversellPolicy({ all: true, capMilli: 50_000 }, OWNER);
  const salt = packedItem("SWITCH SALT C", 25_000, 50_000);

  sellBags(salt, 4, "switch-c-ok");
  assert.equal(stockOf(salt), -50_000, "exactly the limit is allowed");

  assert.throws(
    () => sellBags(salt, 1, "switch-c-no"),
    (e: unknown) => e instanceof SaleError && e.code === "not_enough_stock",
    "one bag past the limit is refused",
  );
  assert.equal(stockOf(salt), -50_000, "and the ledger did not move");
});

test("two lines of the same bag on one receipt are counted together", () => {
  setOversellPolicy({ all: false, capMilli: 0 }, OWNER);
  const salt = packedItem("SWITCH SALT D", 25_000, 50_000);

  assert.throws(
    () =>
      recordSale({
        clientUuid: "switch-d",
        userId: OWNER,
        tier: "retail",
        lines: [
          { itemId: salt, units: 1, unitPriceCents: 100000 },
          { itemId: salt, units: 2, unitPriceCents: 100000 },
        ],
        tenders: [{ method: "cash", amountCents: 300000 }],
      }),
    (e: unknown) => e instanceof SaleError && e.code === "not_enough_stock",
    "one bag and then two more is three off a shelf holding two",
  );
  assert.equal(stockOf(salt), 50_000);

  setOversellPolicy({ all: true, capMilli: 0 }, OWNER);
});
