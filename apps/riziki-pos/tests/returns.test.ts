/**
 * Goods coming back.
 *
 * RIZIKI_DB is pointed at a throwaway file BEFORE anything is imported,
 * because db.ts reads it at module load.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIZIKI_DB = join(mkdtempSync(join(tmpdir(), "riziki-ret-")), "test.db");

import test from "node:test";
import assert from "node:assert/strict";

const { seed } = await import("../src/lib/seed.ts");
const { get, all, run, stockOf } = await import("../src/lib/db.ts");
const { recordReturn, returnsForSale, alreadyReturned, returnableLines, ReturnError } =
  await import("../src/lib/returns.ts");

seed();
const OWNER = 1;

let n = 0;

/** A product with stock, and a completed sale of some of it. */
function sold(opts: { priceCents: number; costCents: number; qtyMilli: number; paidCents?: number }) {
  const name = `RET TEST ${++n}`;
  run(
    `INSERT INTO items (chemical_id, name, kind, canonical_unit, size_milli, unit_label,
                        sellable, price_basis, price_cents, cost_cents)
     VALUES (NULL, ?, 'bulk', 'kg', 20000, 'drum', 1, 'unit', ?, ?)`,
    name,
    opts.priceCents,
    opts.costCents,
  );
  const itemId = get<{ id: number }>(`SELECT id FROM items WHERE name = ?`, name)!.id;
  run(
    `INSERT INTO stock_movements (item_id, delta_milli, reason, user_id) VALUES (?, 200000, 'opening', 1)`,
    itemId,
  );
  run(
    `INSERT INTO sales (client_uuid, at, user_id, tier, total_cents, paid_cents, status)
     VALUES (?, datetime('now'), 1, 'retail', ?, ?, 'completed')`,
    `ret-${n}`,
    opts.priceCents,
    opts.paidCents ?? opts.priceCents,
  );
  const saleId = get<{ id: number }>(`SELECT id FROM sales WHERE client_uuid = ?`, `ret-${n}`)!.id;
  run(
    `INSERT INTO sale_lines (sale_id, item_id, name_snapshot, units, qty_milli,
                             unit_price_cents, line_total_cents, rate_cents, cost_cents)
     VALUES (?, ?, ?, 1, ?, ?, ?, 0, ?)`,
    saleId,
    itemId,
    name,
    opts.qtyMilli,
    opts.priceCents,
    opts.priceCents,
    opts.costCents,
  );
  const lineId = get<{ id: number }>(`SELECT id FROM sale_lines WHERE sale_id = ?`, saleId)!.id;
  // The sale itself takes the stock off.
  run(
    `INSERT INTO stock_movements (item_id, delta_milli, reason, ref_type, ref_id, user_id)
     VALUES (?, ?, 'sale', 'sale', ?, 1)`,
    itemId,
    -opts.qtyMilli,
    saleId,
  );
  return { itemId, saleId, lineId };
}

test("a sealed drum comes back and goes on the shelf", () => {
  const s = sold({ priceCents: 100_000, costCents: 60_000, qtyMilli: 40_000 });
  const before = stockOf(s.itemId);

  const r = recordReturn({
    saleId: s.saleId,
    reason: "Customer ordered the wrong grade",
    lines: [{ saleLineId: s.lineId, qtyMilli: 20_000, restock: true }],
    settle: "refund",
    method: "cash",
    userId: OWNER,
  });

  assert.equal(stockOf(s.itemId), before + 20_000, "half of it is back on the shelf");
  assert.equal(r.refundCents, 50_000, "and half the money went back");
  assert.equal(r.restockedMilli, 20_000);
  assert.equal(r.writtenOffCents, 0);
});

test("an opened drum is written off and never reaches the shelf", () => {
  /*
    THE ONE THAT MATTERS IN THIS TRADE. A drum that was opened, stood in the
    sun, or had something poured into it must not be sold to the next
    customer. The shop takes the loss; it does not pass it on.
  */
  const s = sold({ priceCents: 100_000, costCents: 60_000, qtyMilli: 40_000 });
  const before = stockOf(s.itemId);

  const r = recordReturn({
    saleId: s.saleId,
    reason: "Seal broken, contents cloudy",
    lines: [
      { saleLineId: s.lineId, qtyMilli: 40_000, restock: false, condition: "opened, cloudy" },
    ],
    settle: "refund",
    method: "cash",
    userId: OWNER,
  });

  assert.equal(stockOf(s.itemId), before, "NOTHING went back on the shelf");
  assert.equal(r.refundCents, 100_000, "the customer still got their money");
  assert.equal(r.writtenOffCents, 60_000, "and the shop carries the cost of it");
});

test("stock comes back at the cost it left at, not at today's", () => {
  /*
    Return a drum bought when the shelf cost 600 and value it at today's 900
    and the shop has invented money it never had. The cost is frozen on the
    sale line for exactly this reason.
  */
  const s = sold({ priceCents: 100_000, costCents: 60_000, qtyMilli: 40_000 });
  run(`UPDATE items SET cost_cents = 90_000 WHERE id = ?`, s.itemId); // a price rise since

  recordReturn({
    saleId: s.saleId,
    reason: "Not needed",
    lines: [{ saleLineId: s.lineId, qtyMilli: 40_000, restock: true }],
    settle: "refund",
    method: "cash",
    userId: OWNER,
  });

  const line = get<{ cost_cents: number }>(
    `SELECT cost_cents FROM return_lines WHERE sale_line_id = ?`,
    s.lineId,
  );
  assert.equal(line!.cost_cents, 60_000, "the cost it went out at, not the cost today");
});

test("nothing can come back twice", () => {
  const s = sold({ priceCents: 100_000, costCents: 60_000, qtyMilli: 40_000 });

  recordReturn({
    saleId: s.saleId,
    reason: "First half",
    lines: [{ saleLineId: s.lineId, qtyMilli: 30_000, restock: true }],
    settle: "refund",
    method: "cash",
    userId: OWNER,
  });
  assert.equal(alreadyReturned(s.lineId), 30_000);

  assert.throws(
    () =>
      recordReturn({
        saleId: s.saleId,
        reason: "More than was ever bought",
        lines: [{ saleLineId: s.lineId, qtyMilli: 20_000, restock: true }],
        settle: "refund",
        method: "cash",
        userId: OWNER,
      }),
    ReturnError,
    "only 10 kg is still out",
  );
});

test("a credit comes off the bill instead of out of the till", () => {
  // Nothing paid yet: the whole thing is owed, so the whole thing can be
  // credited and no cash moves.
  const s = sold({ priceCents: 100_000, costCents: 60_000, qtyMilli: 40_000, paidCents: 0 });

  const r = recordReturn({
    saleId: s.saleId,
    reason: "Short delivery",
    lines: [{ saleLineId: s.lineId, qtyMilli: 20_000, restock: true }],
    settle: "credit",
    userId: OWNER,
  });

  assert.equal(r.refundCents, 0, "no cash left the till");
  assert.equal(r.creditCents, 50_000);

  const sale = get<{ total_cents: number; paid_cents: number }>(
    `SELECT total_cents, paid_cents FROM sales WHERE id = ?`,
    s.saleId,
  )!;
  assert.equal(sale.total_cents - sale.paid_cents, 50_000, "and the bill halved");
});

test("a credit bigger than the bill is refused, not parked", () => {
  /*
    The customer has already paid. Crediting money they do not owe would
    record a balance nobody can spend and quietly keep their cash. It has to
    go back.
  */
  const s = sold({ priceCents: 100_000, costCents: 60_000, qtyMilli: 40_000 }); // paid in full

  assert.throws(
    () =>
      recordReturn({
        saleId: s.saleId,
        reason: "Paid in full, wants money back",
        lines: [{ saleLineId: s.lineId, qtyMilli: 40_000, restock: true }],
        settle: "credit",
        userId: OWNER,
      }),
    /has to be refunded/,
  );
});

test("a voided sale takes no returns — everything already went back", () => {
  const s = sold({ priceCents: 100_000, costCents: 60_000, qtyMilli: 40_000 });
  run(`UPDATE sales SET status = 'voided' WHERE id = ?`, s.saleId);

  assert.throws(
    () =>
      recordReturn({
        saleId: s.saleId,
        reason: "Already void",
        lines: [{ saleLineId: s.lineId, qtyMilli: 10_000, restock: true }],
        settle: "refund",
        method: "cash",
        userId: OWNER,
      }),
    /voided/,
  );
});

test("a return cannot be edited or deleted afterwards", () => {
  // Append-only, like every other ledger here. A return that can be changed
  // once the goods are back on the shelf proves nothing.
  const s = sold({ priceCents: 100_000, costCents: 60_000, qtyMilli: 40_000 });
  const r = recordReturn({
    saleId: s.saleId,
    reason: "Fixed record",
    lines: [{ saleLineId: s.lineId, qtyMilli: 10_000, restock: true }],
    settle: "refund",
    method: "cash",
    userId: OWNER,
  });

  assert.throws(() => run(`UPDATE returns SET reason = 'x' WHERE id = ?`, r.returnId), /record/);
  assert.throws(() => run(`DELETE FROM returns WHERE id = ?`, r.returnId), /record/);
});

test("the invoice can show what came back, and in whose words", () => {
  const s = sold({ priceCents: 100_000, costCents: 60_000, qtyMilli: 40_000 });
  recordReturn({
    saleId: s.saleId,
    reason: "Wrong grade supplied",
    lines: [
      { saleLineId: s.lineId, qtyMilli: 20_000, restock: false, condition: "seal broken" },
    ],
    settle: "refund",
    method: "mpesa",
    userId: OWNER,
  });

  const [rec] = returnsForSale(s.saleId);
  assert.ok(rec, "the return is on the invoice");
  assert.equal(rec.method, "mpesa");
  assert.equal(rec.reason, "Wrong grade supplied");
  assert.equal(rec.lines.length, 1);
  assert.equal(rec.lines[0].restock, false, "and says it was written off");
  assert.equal(rec.lines[0].condition, "seal broken");
});

test("every return is written to the activity log", () => {
  const s = sold({ priceCents: 100_000, costCents: 60_000, qtyMilli: 40_000 });
  recordReturn({
    saleId: s.saleId,
    reason: "Logged properly",
    lines: [{ saleLineId: s.lineId, qtyMilli: 10_000, restock: true }],
    settle: "refund",
    method: "cash",
    userId: OWNER,
  });

  const entry = all<{ detail: string }>(
    `SELECT detail FROM audit_log WHERE action = 'goods_returned' AND entity_id = ?`,
    s.saleId,
  );
  assert.equal(entry.length, 1);
  assert.match(entry[0].detail, /Logged properly/);
  assert.match(entry[0].detail, /cash refund/);
});

test("a line of whole containers is offered in containers, not in kilos", () => {
  const name = `RET PACK ${++n}`;
  run(
    `INSERT INTO items (chemical_id, name, kind, canonical_unit, size_milli, unit_label,
                        sellable, price_basis, price_cents, cost_cents)
     VALUES (NULL, ?, 'bulk', 'kg', 20000, 'drum', 1, 'unit', 380000, 300000)`,
    name,
  );
  const itemId = get<{ id: number }>(`SELECT id FROM items WHERE name = ?`, name)!.id;
  run(
    `INSERT INTO sales (client_uuid, at, user_id, tier, total_cents, paid_cents, status)
     VALUES (?, datetime('now'), 1, 'retail', 760000, 0, 'completed')`,
    `pack-${n}`,
  );
  const saleId = get<{ id: number }>(`SELECT id FROM sales WHERE client_uuid = ?`, `pack-${n}`)!.id;
  // Two sealed drums, and 7.5 kg scooped out of a third.
  run(
    `INSERT INTO sale_lines (sale_id, item_id, name_snapshot, units, qty_milli,
                             unit_price_cents, line_total_cents, rate_cents, cost_cents)
     VALUES (?, ?, ?, 2, 40000, 380000, 760000, 0, 600000),
            (?, ?, ?, 1, 7500, 150000, 150000, 0, 112500)`,
    saleId, itemId, name,
    saleId, itemId, name,
  );

  const lines = returnableLines(saleId);
  assert.equal(lines.length, 2);

  assert.equal(lines[0].packMilli, 20000, "two sealed drums are countable as drums");
  assert.equal(lines[0].unitLabel, "drum");
  assert.equal(lines[0].leftMilli / lines[0].packMilli, 2);

  // 7.5 kg is not a whole number of drums, so the screen must ask for weight.
  assert.equal(lines[1].packMilli, 0, "a scooped quantity is not containers");
});
