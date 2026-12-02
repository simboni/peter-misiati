/**
 * The stamp that lets a saved screen be trusted.
 *
 * RIZIKI_DB is pointed at a throwaway file BEFORE anything is imported,
 * because db.ts reads it at module load.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIZIKI_DB = join(mkdtempSync(join(tmpdir(), "riziki-mv-")), "test.db");

import test from "node:test";
import assert from "node:assert/strict";

const { seed } = await import("../src/lib/seed.ts");
const { get, run } = await import("../src/lib/db.ts");
const { moneyVersion } = await import("../src/lib/money-version.ts");

seed();

test("the stamp does not move when nothing chargeable has", () => {
  // The whole fast path rests on this: an unchanged shop must produce an
  // unchanged stamp, or the counter waits for the network every single time
  // and we are back to the lag this replaced.
  const a = moneyVersion();
  const b = moneyVersion();
  assert.equal(a, b, "two reads of an untouched shop agree");
  assert.ok(a.length > 0 && a.includes("-"), `and it looks like a stamp: ${a}`);
});

test("changing a selling price moves it", () => {
  const before = moneyVersion();
  const item = get<{ id: number }>(`SELECT id FROM items WHERE active = 1 LIMIT 1`)!;
  run(`UPDATE items SET price_cents = price_cents + 100 WHERE id = ?`, item.id);
  assert.notEqual(moneyVersion(), before, "the counter must be told to refetch");
});

test("changing a cost moves it too", () => {
  // Costs drive every margin and every recipe figure on the money screens,
  // so a saved copy of those is just as wrong after a delivery is corrected.
  const before = moneyVersion();
  const item = get<{ id: number }>(`SELECT id FROM items WHERE active = 1 LIMIT 1`)!;
  run(`UPDATE items SET cost_cents = cost_cents + 37 WHERE id = ?`, item.id);
  assert.notEqual(moneyVersion(), before);
});

test("changing a bundle price moves it", () => {
  const before = moneyVersion();
  const b = get<{ id: number }>(`SELECT id FROM bundles WHERE active = 1 LIMIT 1`);
  if (!b) return; // a seed without bundles proves nothing either way
  run(`UPDATE bundles SET price_cents = price_cents + 50 WHERE id = ?`, b.id);
  assert.notEqual(moneyVersion(), before);
});

test("recording a sale does not move it", () => {
  /*
    It must answer "has anything I would CHARGE for changed", not "has
    anything happened". If every sale moved the stamp, every till load at
    peak would miss the fast path — which is the one time of day it matters
    most, and the hour the shop complained about.
  */
  const before = moneyVersion();
  run(
    `INSERT INTO sales (client_uuid, at, total_cents, paid_cents)
     VALUES ('mv-test-1', datetime('now'), 1000, 1000)`,
  );
  assert.equal(moneyVersion(), before, "selling things is not a price change");
});
