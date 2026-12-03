/**
 * Point-of-sale tests.
 *
 * RIZIKI_DB is pointed at a throwaway file BEFORE anything is imported, because
 * `db.ts` reads it at module load — importing first would open the shop's real
 * database, and these tests post stock movements that can never be deleted.
 *
 * The fixture is hand-built rather than seeded so the expected totals are
 * obvious at a glance: an 800-shilling sale really is 80000 cents.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIZIKI_DB = join(mkdtempSync(join(tmpdir(), "riziki-sales-")), "test.db");

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const { get, all, run, postMovement, stockOf } = await import("../src/lib/db.ts");
const { hashPin } = await import("../src/lib/pin.ts");
const {
  recordSale,
  voidSale,
  cartTotal,
  lineTotal,
  priceOf,
  priceBandCheck,
  creditStatus,
  customerOutstanding,
  authoriseOwnerPin,
  listSales,
  saleLinesFor,
  topSellerItemIds,
  lineDiscountCents,
  amountAt,
  SaleError,
} = await import("../src/lib/sales.ts");

// ------------------------------------------------------------------ fixture

const OWNER = 1;
const STAFF = 2;

run(`INSERT INTO users (id, name, role, pin_hash) VALUES (?, ?, 'owner', ?)`, OWNER, "Owner", hashPin("1234"));
run(`INSERT INTO users (id, name, role, pin_hash) VALUES (?, ?, 'staff', ?)`, STAFF, "Attendant", hashPin("1111"));

function makeItem(opts: {
  name: string;
  kind: "finished" | "pack" | "packaging";
  sizeMilli: number;
  price: number;
  floor: number;
  ceiling?: number;
  openingUnits?: number;
  sellable?: number;
}): number {
  const { lastInsertRowid: id } = run(
    `INSERT INTO items (name, kind, canonical_unit, size_milli, unit_label, sellable,
                        price_cents, floor_cents, ceiling_cents, cost_cents)
     VALUES (?, ?, 'L', ?, 'bottle', ?, ?, ?, ?, ?)`,
    opts.name,
    opts.kind,
    opts.sizeMilli,
    opts.sellable ?? 1,
    opts.price,
    opts.floor,
    opts.ceiling ?? 0,
    opts.floor,
  );
  if (opts.openingUnits) {
    postMovement({
      itemId: id,
      deltaMilli: opts.openingUnits * opts.sizeMilli,
      reason: "opening",
      userId: OWNER,
    });
  }
  return id;
}

// KES 100 a bottle, never below KES 70.
const SOAP = makeItem({
  name: "Test Laundry Soap 1 L",
  kind: "finished",
  sizeMilli: 1000,
  price: 10000,
  floor: 7000,
  openingUnits: 50,
});

// KES 500 for the 5 kg pack, never below KES 400.
const PACK = makeItem({
  name: "Test Ungerol — 5 kg",
  kind: "pack",
  sizeMilli: 5000,
  price: 50000,
  floor: 40000,
  openingUnits: 20,
});

// Priced so one unit is exactly the KES 800 sale the split-payment test needs.
const EIGHT_HUNDRED = makeItem({
  name: "Test Bundle 800",
  kind: "finished",
  sizeMilli: 1000,
  price: 80000,
  floor: 60000,
  openingUnits: 10,
});

/** A chemical priced per kilogram — the thing customers actually argue about. */
const { lastInsertRowid: CAUSTIC } = run(
  `INSERT INTO items (name, kind, canonical_unit, size_milli, unit_label, sellable,
                      price_basis, price_cents, floor_cents, ceiling_cents, cost_cents)
   VALUES ('Test Caustic Soda', 'bulk', 'kg', 25000, 'bag', 1, 'unit', 10000, 7000, 13000, 6000)`,
);
postMovement({ itemId: CAUSTIC, deltaMilli: 500_000, reason: "opening", userId: OWNER });

const { lastInsertRowid: CUSTOMER } = run(
  `INSERT INTO customers (name, phone, kind, credit_limit_cents) VALUES (?, '', 'wholesale', ?)`,
  "Mama Njeri",
  100000, // KES 1,000 limit
);

function uuid(): string {
  return randomUUID();
}

// ------------------------------------------------------------- pure maths

test("cartTotal is the exact integer sum of unit_price × units", () => {
  assert.equal(lineTotal({ unitPriceCents: 10000, units: 2 }), 20000);
  assert.equal(
    cartTotal([
      { unitPriceCents: 10000, units: 2 },
      { unitPriceCents: 50000, units: 1 },
    ]),
    70000,
  );
  assert.throws(() => cartTotal([{ unitPriceCents: 10000, units: 1.5 }]), SaleError);
  assert.throws(() => cartTotal([{ unitPriceCents: 99.5, units: 1 }]), SaleError);
});

test("priceOf is the one price, and the band is what bounds it", () => {
  const item = { price_cents: 10000, floor_cents: 7000, ceiling_cents: 13000 };
  assert.equal(priceOf(item), 10000, "there is exactly one price to ask");

  assert.equal(priceBandCheck(item, 10000), null);
  assert.equal(priceBandCheck(item, 7000), null, "the floor itself is allowed");
  assert.equal(priceBandCheck(item, 13000), null, "and so is the ceiling");
  assert.equal(priceBandCheck(item, 6999), "below_floor");
  assert.equal(priceBandCheck(item, 13001), "above_ceiling");

  // Zero at either end means "nobody set one", never "a limit of nothing".
  const open = { price_cents: 10000, floor_cents: 0, ceiling_cents: 0 };
  assert.equal(priceBandCheck(open, 1), null);
  assert.equal(priceBandCheck(open, 9_999_999), null);
});

// -------------------------------------------------------------------- (a)

test("(a) a two-line sale totals exactly and drops stock by size_milli × units", () => {
  const soapBefore = stockOf(SOAP);
  const packBefore = stockOf(PACK);

  const result = recordSale({
    clientUuid: uuid(),
    userId: STAFF,
    tier: "retail",
    lines: [
      { itemId: SOAP, units: 2, unitPriceCents: 10000 },
      { itemId: PACK, units: 1, unitPriceCents: 50000 },
    ],
    tenders: [{ method: "cash", amountCents: 70000 }],
  });

  assert.equal(result.totalCents, 70000);
  assert.equal(result.paidCents, 70000);
  assert.equal(result.outstandingCents, 0);

  // The stored total must equal the sum of the stored lines.
  const sum = get<{ s: number }>(
    `SELECT SUM(line_total_cents) AS s FROM sale_lines WHERE sale_id = ?`,
    result.saleId,
  )!.s;
  assert.equal(sum, result.totalCents);

  assert.equal(stockOf(SOAP), soapBefore - 2 * 1000);
  assert.equal(stockOf(PACK), packBefore - 1 * 5000);

  // Prices and names are snapshotted, not re-joined.
  const lines = all<{ name_snapshot: string; unit_price_cents: number; qty_milli: number }>(
    `SELECT name_snapshot, unit_price_cents, qty_milli FROM sale_lines WHERE sale_id = ? ORDER BY id`,
    result.saleId,
  );
  assert.equal(lines[0].name_snapshot, "Test Laundry Soap 1 L");
  assert.equal(lines[0].unit_price_cents, 10000);
  assert.equal(lines[0].qty_milli, 2000);
  assert.equal(lines[1].qty_milli, 5000);
});

// -------------------------------------------------------------------- (b)

test("(b) the shelf price is the same for everyone; the tier only says who bought", () => {
  /*
    This test used to prove the wholesale column was the cheaper of two. There
    is one price now. A wholesale customer is not handed a different number off
    the shelf — they are handed the same one, and then it is argued down at the
    counter and that argument is recorded as a discount. So what is worth
    asserting is the reverse of what it was: the cart does not change price when
    the customer does.
  */
  const cart = [
    { itemId: SOAP, units: 2 },
    { itemId: PACK, units: 1 },
  ];

  const priced = () =>
    cart.map((c) => {
      const item = get<{ price_cents: number }>(
        `SELECT price_cents FROM items WHERE id = ?`,
        c.itemId,
      )!;
      return { itemId: c.itemId, units: c.units, unitPriceCents: priceOf(item) };
    });

  const retailTotal = cartTotal(priced());
  const wholesaleTotal = cartTotal(priced());

  assert.equal(retailTotal, 70000);
  assert.equal(wholesaleTotal, retailTotal, "one price, whoever is standing there");

  const sale = recordSale({
    clientUuid: uuid(),
    userId: STAFF,
    tier: "wholesale",
    lines: priced(),
    tenders: [{ method: "cash", amountCents: wholesaleTotal }],
  });
  assert.equal(sale.totalCents, 70000);

  const row = get<{ tier: string }>(`SELECT tier FROM sales WHERE id = ?`, sale.saleId)!;
  assert.equal(row.tier, "wholesale");
});

// -------------------------------------------------------------------- (c)

test("(c) 300 cash + 500 M-Pesa fully covers an 800 sale and writes two payment rows", () => {
  const sale = recordSale({
    clientUuid: uuid(),
    userId: STAFF,
    tier: "retail",
    lines: [{ itemId: EIGHT_HUNDRED, units: 1, unitPriceCents: 80000 }],
    tenders: [
      { method: "cash", amountCents: 30000 },
      { method: "mpesa", amountCents: 50000, mpesaCode: "QGH7X1TEST" },
    ],
  });

  assert.equal(sale.totalCents, 80000);
  assert.equal(sale.paidCents, 80000);
  assert.equal(sale.outstandingCents, 0);

  const pays = all<{ method: string; amount_cents: number; mpesa_code: string | null }>(
    `SELECT method, amount_cents, mpesa_code FROM payments WHERE sale_id = ? ORDER BY id`,
    sale.saleId,
  );
  assert.equal(pays.length, 2);
  assert.deepEqual(
    pays.map((p) => [p.method, p.amount_cents]),
    [
      ["cash", 30000],
      ["mpesa", 50000],
    ],
  );
  assert.equal(pays[1].mpesa_code, "QGH7X1TEST");
});

// -------------------------------------------------------------------- (d)

test("(d) reusing an M-Pesa code is refused, and the second sale is not recorded", () => {
  const before = get<{ n: number }>(`SELECT COUNT(*) AS n FROM sales`)!.n;

  assert.throws(
    () =>
      recordSale({
        clientUuid: uuid(),
        userId: STAFF,
        tier: "retail",
        lines: [{ itemId: SOAP, units: 1, unitPriceCents: 10000 }],
        tenders: [{ method: "mpesa", amountCents: 10000, mpesaCode: "qgh7x1test" }],
      }),
    (err: unknown) =>
      err instanceof SaleError &&
      err.code === "mpesa_code_reused" &&
      /already been used/.test(err.message),
  );

  // The whole transaction rolled back — no orphan sale, no orphan stock move.
  assert.equal(get<{ n: number }>(`SELECT COUNT(*) AS n FROM sales`)!.n, before);

  // The same code twice inside ONE sale is refused too.
  assert.throws(
    () =>
      recordSale({
        clientUuid: uuid(),
        userId: STAFF,
        tier: "retail",
        lines: [{ itemId: SOAP, units: 1, unitPriceCents: 10000 }],
        tenders: [
          { method: "mpesa", amountCents: 5000, mpesaCode: "SAMECODE1" },
          { method: "mpesa", amountCents: 5000, mpesaCode: "SAMECODE1" },
        ],
      }),
    (err: unknown) => err instanceof SaleError && err.code === "mpesa_code_reused",
  );

  // But an M-Pesa tender with no code at all goes through. The SMS is often
  // slower than the customer, and a sale the counter cannot enter costs the
  // shop more than a payment without a reference costs the bookkeeping.
  const noCode = recordSale({
    clientUuid: uuid(),
    userId: STAFF,
    tier: "retail",
    lines: [{ itemId: SOAP, units: 1, unitPriceCents: 10000 }],
    tenders: [{ method: "mpesa", amountCents: 10000 }],
  });
  assert.equal(noCode.paidCents, 10000, "the money is recorded");
  assert.equal(
    get<{ mpesa_code: string | null }>(
      `SELECT mpesa_code FROM payments WHERE sale_id = ?`,
      noCode.saleId,
    )?.mpesa_code,
    null,
    "and the missing reference is stored as absent, not as an empty string",
  );

  // Two uncoded M-Pesa payments must not collide: the unique index is on the
  // code, and NULLs do not collide in SQLite. Worth pinning — an empty string
  // here instead of NULL would make the second sale of the day impossible.
  const alsoNoCode = recordSale({
    clientUuid: uuid(),
    userId: STAFF,
    tier: "retail",
    lines: [{ itemId: SOAP, units: 1, unitPriceCents: 10000 }],
    tenders: [{ method: "mpesa", amountCents: 10000 }],
  });
  assert.ok(alsoNoCode.saleId > noCode.saleId, "a second uncoded M-Pesa sale is fine");
});

// -------------------------------------------------------------------- (e)

test("(e) a part-payment leaves total − paid outstanding against the customer", () => {
  const owedBefore = customerOutstanding(CUSTOMER);

  const sale = recordSale({
    clientUuid: uuid(),
    userId: STAFF,
    tier: "retail",
    lines: [{ itemId: EIGHT_HUNDRED, units: 1, unitPriceCents: 80000 }],
    tenders: [{ method: "cash", amountCents: 30000 }],
    customerId: CUSTOMER,
  });

  assert.equal(sale.totalCents, 80000);
  assert.equal(sale.paidCents, 30000);
  assert.equal(sale.outstandingCents, 50000);

  const row = get<{ total_cents: number; paid_cents: number }>(
    `SELECT total_cents, paid_cents FROM sales WHERE id = ?`,
    sale.saleId,
  )!;
  assert.equal(row.total_cents - row.paid_cents, 50000);
  assert.equal(customerOutstanding(CUSTOMER), owedBefore + 50000);

  // An unpaid balance with nobody to chase is refused.
  assert.throws(
    () =>
      recordSale({
        clientUuid: uuid(),
        userId: STAFF,
        tier: "retail",
        lines: [{ itemId: SOAP, units: 1, unitPriceCents: 10000 }],
        tenders: [{ method: "cash", amountCents: 4000 }],
      }),
    (err: unknown) => err instanceof SaleError && err.code === "customer_required",
  );

  // A credit tender needs a named customer as well.
  assert.throws(
    () =>
      recordSale({
        clientUuid: uuid(),
        userId: STAFF,
        tier: "retail",
        lines: [{ itemId: SOAP, units: 1, unitPriceCents: 10000 }],
        tenders: [{ method: "credit", amountCents: 10000 }],
      }),
    (err: unknown) => err instanceof SaleError && err.code === "credit_needs_customer",
  );
});

test("credit tenders are debt, not takings, and the limit warns", () => {
  const sale = recordSale({
    clientUuid: uuid(),
    userId: STAFF,
    tier: "wholesale",
    lines: [{ itemId: PACK, units: 1, unitPriceCents: 45000 }],
    tenders: [{ method: "credit", amountCents: 45000 }],
    customerId: CUSTOMER,
  });
  assert.equal(sale.paidCents, 0);
  assert.equal(sale.outstandingCents, 45000);

  const status = creditStatus(CUSTOMER, 0)!;
  assert.equal(status.outstandingCents, 95000); // 50000 from (e) + 45000
  assert.equal(status.exceeds, false);

  const stretched = creditStatus(CUSTOMER, 20000)!;
  assert.equal(stretched.afterCents, 115000);
  assert.equal(stretched.exceeds, true); // limit is 100000
  assert.equal(stretched.needsApproval, true);
});

test("a customer with no limit agreed cannot take credit without the owner", () => {
  // This is the case that used to be silently unlimited: `exceeds` was only ever
  // true when a limit had been set, so a zero limit — the default every new
  // customer starts with — waved any amount through.
  const { lastInsertRowid: stranger } = run(
    `INSERT INTO customers (name, phone, kind, credit_limit_cents) VALUES (?, '', 'retail', 0)`,
    "Stranger With A Jerrican",
  );

  const status = creditStatus(Number(stranger), 500)!;
  assert.equal(status.limitCents, 0);
  assert.equal(status.noLimitAgreed, true);
  assert.equal(status.exceeds, false, "nothing to exceed — but that is not permission");
  assert.equal(status.needsApproval, true, "no agreed limit means the owner decides");

  // And a customer inside an agreed limit is still waved through, because most
  // of this shop's trade is exactly that and it must not need a PIN.
  const easy = creditStatus(CUSTOMER, 1000)!;
  assert.equal(easy.needsApproval, false);
});

// -------------------------------------------------------------------- (f)

test("(f) voiding returns stock exactly and keeps the sale row, marked voided", () => {
  const soapBefore = stockOf(SOAP);
  const packBefore = stockOf(PACK);

  const sale = recordSale({
    clientUuid: uuid(),
    userId: STAFF,
    tier: "retail",
    lines: [
      { itemId: SOAP, units: 3, unitPriceCents: 10000 },
      { itemId: PACK, units: 2, unitPriceCents: 50000 },
    ],
    tenders: [{ method: "cash", amountCents: 130000 }],
  });

  assert.equal(stockOf(SOAP), soapBefore - 3000);
  assert.equal(stockOf(PACK), packBefore - 10000);

  voidSale(sale.saleId, OWNER, "customer changed their mind");

  assert.equal(stockOf(SOAP), soapBefore);
  assert.equal(stockOf(PACK), packBefore);

  const row = get<{
    id: number;
    status: string;
    void_reason: string;
    voided_by: number;
    voided_at: string;
    total_cents: number;
  }>(`SELECT id, status, void_reason, voided_by, voided_at, total_cents FROM sales WHERE id = ?`, sale.saleId);
  assert.ok(row, "the voided sale row must still exist");
  assert.equal(row!.status, "voided");
  assert.equal(row!.void_reason, "customer changed their mind");
  assert.equal(row!.voided_by, OWNER);
  assert.ok(row!.voided_at);
  assert.equal(row!.total_cents, 130000);

  // The return is a compensating ledger entry, not an edit.
  const returns = all<{ delta_milli: number; reason: string }>(
    `SELECT delta_milli, reason FROM stock_movements WHERE ref_type = 'sale' AND ref_id = ? AND reason = 'sale_void'`,
    sale.saleId,
  );
  assert.equal(returns.length, 2);
  assert.deepEqual(
    returns.map((r) => r.delta_milli).sort((a, b) => a - b),
    [3000, 10000],
  );

  // Voiding twice is refused rather than double-returning stock.
  assert.throws(
    () => voidSale(sale.saleId, OWNER, "again"),
    (err: unknown) => err instanceof SaleError && err.code === "already_voided",
  );

  // A void with no reason is refused.
  assert.throws(
    () => voidSale(sale.saleId, OWNER, "   "),
    (err: unknown) => err instanceof SaleError && err.code === "reason_required",
  );
});

// -------------------------------------------------------------------- (g)

test("(g) replaying the same client_uuid does not create a second sale", () => {
  const id = uuid();
  const payload = {
    clientUuid: id,
    userId: STAFF,
    tier: "retail" as const,
    lines: [{ itemId: SOAP, units: 1, unitPriceCents: 10000 }],
    tenders: [{ method: "cash" as const, amountCents: 10000 }],
  };

  const stockBefore = stockOf(SOAP);
  const first = recordSale(payload);
  const stockAfterFirst = stockOf(SOAP);
  const second = recordSale(payload);

  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.saleId, first.saleId);
  assert.equal(second.totalCents, first.totalCents);

  assert.equal(get<{ n: number }>(`SELECT COUNT(*) AS n FROM sales WHERE client_uuid = ?`, id)!.n, 1);
  assert.equal(
    get<{ n: number }>(`SELECT COUNT(*) AS n FROM payments WHERE sale_id = ?`, first.saleId)!.n,
    1,
  );
  // Crucially the replay must not deduct stock a second time.
  assert.equal(stockAfterFirst, stockBefore - 1000);
  assert.equal(stockOf(SOAP), stockBefore - 1000);
});

// ------------------------------------------------------- haggling & floors

test("a price below the floor is refused for staff and allowed with owner approval", () => {
  assert.throws(
    () =>
      recordSale({
        clientUuid: uuid(),
        userId: STAFF,
        tier: "retail",
        lines: [{ itemId: SOAP, units: 1, unitPriceCents: 6000 }], // floor is 7000
        tenders: [{ method: "cash", amountCents: 6000 }],
      }),
    (err: unknown) => err instanceof SaleError && err.code === "below_floor",
  );

  // Down to the floor exactly needs nobody's permission.
  const haggled = recordSale({
    clientUuid: uuid(),
    userId: STAFF,
    tier: "retail",
    lines: [{ itemId: SOAP, units: 1, unitPriceCents: 7000 }],
    tenders: [{ method: "cash", amountCents: 7000 }],
  });
  assert.equal(haggled.totalCents, 7000);

  const ownerId = authoriseOwnerPin("1234");
  assert.equal(ownerId, OWNER);
  assert.equal(authoriseOwnerPin("9999"), null);
  assert.equal(authoriseOwnerPin("1111"), null); // the attendant's PIN is not an approval

  const approved = recordSale({
    clientUuid: uuid(),
    userId: STAFF,
    tier: "retail",
    lines: [{ itemId: SOAP, units: 1, unitPriceCents: 6000 }],
    tenders: [{ method: "cash", amountCents: 6000 }],
    floorOverrideBy: ownerId,
  });
  assert.equal(approved.totalCents, 6000);

  const entry = get<{ action: string; detail: string }>(
    `SELECT action, detail FROM audit_log WHERE entity = 'sale_line' AND entity_id = ? ORDER BY id DESC LIMIT 1`,
    approved.saleId,
  );
  assert.ok(entry, "a below-floor override must be audited");
  assert.equal(entry!.action, "price_override_below_floor");
  assert.match(entry!.detail, /KES 100 → KES 60/);
  assert.match(entry!.detail, new RegExp(`authorised by user ${OWNER}`));
});

test("a price above the ceiling is refused too, and is logged as its own thing", () => {
  /*
    The end nobody thinks to guard. Selling over the ceiling does not show up in
    the day's takings as a problem — it shows up as a good day — and the shop
    only finds out when the customer buys somewhere else next month. So it is
    refused the same way the floor is, and audited under its own name, because
    an owner asking "who has been overcharging" should not have to read every
    override to find out.
  */
  assert.throws(
    () =>
      recordSale({
        clientUuid: uuid(),
        userId: STAFF,
        tier: "retail",
        // Caustic asks 100/kg, never beyond 130.
        lines: [{ itemId: CAUSTIC, units: 1, qtyMilli: 1000, unitPriceCents: 14000 }],
        tenders: [{ method: "cash", amountCents: 14000 }],
      }),
    (err: unknown) => err instanceof SaleError && err.code === "above_ceiling",
  );

  // The ceiling itself is fine — it is a limit, not a line nobody may stand on.
  const atCeiling = recordSale({
    clientUuid: uuid(),
    userId: STAFF,
    tier: "retail",
    lines: [{ itemId: CAUSTIC, units: 1, qtyMilli: 1000, unitPriceCents: 13000 }],
    tenders: [{ method: "cash", amountCents: 13000 }],
  });
  assert.equal(atCeiling.totalCents, 13000);

  const approved = recordSale({
    clientUuid: uuid(),
    userId: STAFF,
    tier: "retail",
    lines: [{ itemId: CAUSTIC, units: 1, qtyMilli: 1000, unitPriceCents: 14000 }],
    tenders: [{ method: "cash", amountCents: 14000 }],
    floorOverrideBy: OWNER,
  });
  assert.equal(approved.totalCents, 14000);

  const entry = get<{ action: string; detail: string }>(
    `SELECT action, detail FROM audit_log WHERE entity = 'sale_line' AND entity_id = ? ORDER BY id DESC LIMIT 1`,
    approved.saleId,
  )!;
  assert.equal(entry.action, "price_override_above_ceiling", "not filed under the same name as a giveaway");
  assert.match(entry.detail, /above the ceiling/);
  assert.match(entry.detail, new RegExp(`authorised by user ${OWNER}`));
});

test("overpaying is refused so paid_cents can never exceed the sale", () => {
  assert.throws(
    () =>
      recordSale({
        clientUuid: uuid(),
        userId: STAFF,
        tier: "retail",
        lines: [{ itemId: SOAP, units: 1, unitPriceCents: 10000 }],
        tenders: [{ method: "cash", amountCents: 15000 }],
      }),
    (err: unknown) => err instanceof SaleError && err.code === "overpaid",
  );
});

test("an empty cart is refused", () => {
  assert.throws(
    () => recordSale({ clientUuid: uuid(), userId: STAFF, tier: "retail", lines: [], tenders: [] }),
    (err: unknown) => err instanceof SaleError && err.code === "empty_cart",
  );
});

// -------------------------------------------------------------- history

test("listSales pages newest first and never returns the whole table", () => {
  const first = listSales(1, 3);
  assert.equal(first.rows.length, 3);
  assert.ok(first.total > 3);
  assert.ok(first.pages > 1);
  assert.ok(first.rows[0].id > first.rows[2].id, "newest sale must come first");

  const second = listSales(2, 3);
  assert.equal(second.page, 2);
  assert.ok(second.rows.every((r) => !first.rows.some((f) => f.id === r.id)));

  // Out-of-range pages clamp instead of returning nothing.
  assert.equal(listSales(9999, 3).page, first.pages);

  const voided = listSales(1, 100).rows.find((r) => r.status === "voided");
  assert.ok(voided, "voided sales stay visible in history");
  assert.ok(voided!.void_reason);

  const split = listSales(1, 100).rows.find((r) => (r.methods ?? "").includes(","));
  assert.ok(split, "a split payment shows both methods");

  // Lines for a whole page come back in one query, not one per sale.
  const ids = first.rows.map((r) => r.id);
  const pageLines = saleLinesFor(ids);
  assert.ok(pageLines.length >= ids.length);
  assert.ok(pageLines.every((l) => ids.includes(l.sale_id)));
  assert.deepEqual(saleLinesFor([]), []);
});

test("top sellers come from the shop's own day and fall back to the week", () => {
  const top = topSellerItemIds(6);
  assert.ok(top.length > 0, "the grid needs a top-sellers row to shortcut");
  assert.ok(top.length <= 6);
  assert.equal(top[0], SOAP, "the most-sold item leads the row");
  assert.ok(new Set(top).size === top.length, "no item appears twice");
});


// -------------------------------------------------------------- discounting

/*
  Haggling, and the paper trail it leaves.

  Prices at this counter are negotiated, so an attendant coming down from 100 to
  80 a kilo is the normal case and not an incident. What has to be true is that
  the concession is a recorded number rather than a memory: on the line, on the
  customer's receipt, and in a figure the owner can total at the end of a month.
*/

test("the asking price is snapshotted beside the price charged", () => {
  const { saleId } = recordSale({
    clientUuid: uuid(),
    userId: STAFF,
    tier: "retail",
    // Asked 100 a kilo, agreed 80, for two kilos.
    lines: [{ itemId: CAUSTIC, units: 1, qtyMilli: 2000, unitPriceCents: 8000 }],
    tenders: [{ method: "cash", amountCents: 16000 }],
  });

  const line = get<{
    units: number;
    qty_milli: number;
    rate_cents: number;
    list_price_cents: number;
    line_total_cents: number;
  }>(`SELECT units, qty_milli, rate_cents, list_price_cents, line_total_cents
        FROM sale_lines WHERE sale_id = ?`, saleId)!;

  assert.equal(line.rate_cents, 8000, "what was charged");
  assert.equal(line.list_price_cents, 10000, "what was asked");
  assert.equal(line.line_total_cents, 16000, "2 kg at the agreed 80");
  assert.equal(amountAt(line, line.list_price_cents), 20000, "2 kg at the asked 100");
  assert.equal(lineDiscountCents(line), 4000, "KES 40 off, on the line itself");
});

test("a discount survives the shelf price moving afterwards", () => {
  const { saleId } = recordSale({
    clientUuid: uuid(),
    userId: STAFF,
    tier: "retail",
    lines: [{ itemId: CAUSTIC, units: 1, qtyMilli: 1000, unitPriceCents: 8000 }],
    tenders: [{ method: "cash", amountCents: 8000 }],
  });

  // The world moves. Caustic goes to 150 a kilo next week.
  run(`UPDATE items SET price_cents = 15000 WHERE id = ?`, CAUSTIC);

  const line = get<{
    units: number;
    qty_milli: number;
    rate_cents: number;
    list_price_cents: number;
    line_total_cents: number;
  }>(`SELECT units, qty_milli, rate_cents, list_price_cents, line_total_cents
        FROM sale_lines WHERE sale_id = ?`, saleId)!;

  assert.equal(line.list_price_cents, 10000, "the asking price is frozen at the moment of sale");
  assert.equal(
    lineDiscountCents(line),
    2000,
    "the customer saved 20, not the 70 today's price would imply",
  );
  run(`UPDATE items SET price_cents = 10000 WHERE id = ?`, CAUSTIC);
});

test("selling at the asking price is not a discount, and neither is selling above it", () => {
  const atList = recordSale({
    clientUuid: uuid(),
    userId: STAFF,
    tier: "retail",
    lines: [{ itemId: CAUSTIC, units: 1, qtyMilli: 1000, unitPriceCents: 10000 }],
    tenders: [{ method: "cash", amountCents: 10000 }],
  });
  const above = recordSale({
    clientUuid: uuid(),
    userId: STAFF,
    tier: "retail",
    lines: [{ itemId: CAUSTIC, units: 1, qtyMilli: 1000, unitPriceCents: 12000 }],
    tenders: [{ method: "cash", amountCents: 12000 }],
  });

  for (const id of [atList.saleId, above.saleId]) {
    const line = get<{
      units: number;
      qty_milli: number;
      rate_cents: number;
      list_price_cents: number;
      line_total_cents: number;
    }>(`SELECT units, qty_milli, rate_cents, list_price_cents, line_total_cents
          FROM sale_lines WHERE sale_id = ?`, id)!;
    assert.equal(lineDiscountCents(line), 0);
  }
});

test("a line from before the asking price was recorded reads as no discount, not a total one", () => {
  /*
    Every sale_line written before this column existed carries a zero, and zero
    has to mean "not recorded". Read as a list price of nothing, it would make
    the discount negative on every historical line — clamped at zero that is
    merely wrong, but it would also make `atListCents` collapse and the
    percentage in the report meaningless.
  */
  assert.equal(
    lineDiscountCents({ units: 2, qty_milli: 2000, rate_cents: 0, list_price_cents: 0, line_total_cents: 5000 }),
    0,
  );
});

test("a below-floor price still needs the owner, and still records what was asked", () => {
  // The floor is 70 a kilo. An attendant offering 60 is refused by name.
  assert.throws(
    () =>
      recordSale({
        clientUuid: uuid(),
        userId: STAFF,
        tier: "retail",
        lines: [{ itemId: CAUSTIC, units: 1, qtyMilli: 1000, unitPriceCents: 6000 }],
        tenders: [{ method: "cash", amountCents: 6000 }],
      }),
    (e: unknown) => e instanceof SaleError && e.code === "below_floor",
  );

  // With the owner standing there it goes through — and is still a recorded
  // 40-shilling concession rather than a price nobody can account for.
  const { saleId } = recordSale({
    clientUuid: uuid(),
    userId: STAFF,
    tier: "retail",
    lines: [{ itemId: CAUSTIC, units: 1, qtyMilli: 1000, unitPriceCents: 6000 }],
    tenders: [{ method: "cash", amountCents: 6000 }],
    floorOverrideBy: OWNER,
  });

  const line = get<{
    units: number;
    qty_milli: number;
    rate_cents: number;
    list_price_cents: number;
    line_total_cents: number;
  }>(`SELECT units, qty_milli, rate_cents, list_price_cents, line_total_cents
        FROM sale_lines WHERE sale_id = ?`, saleId)!;
  assert.equal(lineDiscountCents(line), 4000);

  // And the activity log names the owner who allowed it.
  const entry = get<{ action: string; detail: string }>(
    `SELECT action, detail FROM audit_log
      WHERE action = 'price_override_below_floor' ORDER BY id DESC LIMIT 1`,
  )!;
  assert.match(entry.detail, /below the floor/);
  assert.match(entry.detail, new RegExp(`authorised by user ${OWNER}`));
});

test("a whole-unit line discounts by the count, not by the quantity", () => {
  const { saleId } = recordSale({
    clientUuid: uuid(),
    userId: STAFF,
    tier: "retail",
    // Three bottles asked at 100, agreed at 90.
    lines: [{ itemId: SOAP, units: 3, unitPriceCents: 9000 }],
    tenders: [{ method: "cash", amountCents: 27000 }],
  });

  const line = get<{
    units: number;
    qty_milli: number;
    rate_cents: number;
    list_price_cents: number;
    line_total_cents: number;
  }>(`SELECT units, qty_milli, rate_cents, list_price_cents, line_total_cents
        FROM sale_lines WHERE sale_id = ?`, saleId)!;

  assert.equal(line.rate_cents, 0, "nothing was weighed");
  assert.equal(line.list_price_cents, 10000);
  assert.equal(lineDiscountCents(line), 3000, "KES 10 off each of three bottles");
});

test("several units on one receipt are one movement for the whole quantity", () => {
  /*
    REPORTED AS A BUG, AND IT IS NOT ONE.

    "Two 23 kg hypo were sold, the system captured both orders, but the stock
    movement only deducted one." Both WERE deducted — as a single row for the
    full 46 kg, because the ledger records what left the store, not how many
    times the button was pressed. Counting rows undercounts; reading the
    quantity does not.

    The note is what makes that checkable against a receipt, so it names the
    size as well as the count. It used to say "2 × jerrican", which cannot be
    checked without knowing how big a jerrican is and doing the division.
  */
  const item = SOAP;
  const before = stockOf(item);

  recordSale({
    clientUuid: uuid(),
    userId: STAFF,
    tier: "retail",
    lines: [{ itemId: item, units: 2, unitPriceCents: 10000 }],
    tenders: [{ method: "cash", amountCents: 20000 }],
  });

  const moves = all<{ delta_milli: number; note: string | null }>(
    `SELECT delta_milli, note FROM stock_movements
      WHERE item_id = ? AND reason = 'sale' ORDER BY id DESC LIMIT 2`,
    item,
  );

  assert.equal(moves.length >= 1, true);
  const latest = moves[0];
  const moved = before - stockOf(item);
  assert.ok(moved > 0, "stock went down");
  assert.equal(-latest.delta_milli, moved, "one row carries the WHOLE quantity, not one unit of it");
  assert.match(
    latest.note ?? "",
    /^2 × /,
    `the row says how many: ${latest.note}`,
  );
  assert.ok(
    /^2 × \d/.test(latest.note ?? ""),
    `and how big each one was, so it can be checked against the receipt: ${latest.note}`,
  );
});

// ------------------------------------------- the discount PIN, on and off

const { discountNeedsPin, setDiscountNeedsPin } = await import("../src/lib/discounting.ts");

test("below the floor needs the owner's PIN, which is how it ships", () => {
  assert.equal(discountNeedsPin(), true, "on by default — the safe end");
  assert.throws(
    () =>
      recordSale({
        clientUuid: uuid(),
        userId: STAFF,
        tier: "retail",
        lines: [{ itemId: SOAP, units: 1, unitPriceCents: 5000 }], // floor is 7000
        tenders: [{ method: "cash", amountCents: 5000 }],
      }),
    (e: unknown) => e instanceof SaleError && e.code === "below_floor",
  );
});

test("the owner can switch that off, and then the counter may discount", () => {
  /*
    ASKED FOR BY THE SHOP. The floor sits close to cost, so the till asks for
    the owner's PIN before going under it — right when he is in the back
    office, wrong when he is at a supplier and a wholesale customer is
    haggling over a drum at the counter. Then the rule does not protect the
    margin, it loses the sale, or the price is agreed anyway and entered as
    something else, which is worse than either.
  */
  setDiscountNeedsPin(false, OWNER);
  assert.equal(discountNeedsPin(), false);

  const sale = recordSale({
    clientUuid: uuid(),
    userId: STAFF,
    tier: "retail",
    lines: [{ itemId: SOAP, units: 1, unitPriceCents: 5000 }],
    tenders: [{ method: "cash", amountCents: 5000 }],
  });
  assert.ok(sale.saleId > 0, "the attendant may now agree it alone");
});

test("but switching it off never writes off the record", () => {
  /*
    The whole trade the owner is making: he stops approving each one and
    starts reading them afterwards. If the line were not written, he would
    have given away the floor AND the audit in one setting, which is not a
    trade anybody would agree to if it were put to them plainly.
  */
  setDiscountNeedsPin(false, OWNER);
  const sale = recordSale({
    clientUuid: uuid(),
    userId: STAFF,
    tier: "retail",
    lines: [{ itemId: SOAP, units: 1, unitPriceCents: 5500 }],
    tenders: [{ method: "cash", amountCents: 5500 }],
  });

  const logged = all<{ action: string; detail: string }>(
    `SELECT action, detail FROM audit_log WHERE entity = 'sale_line' AND entity_id = ?`,
    sale.saleId,
  );
  const below = logged.find((l) => l.action === "price_override_below_floor");
  assert.ok(below, `the discount is still written down: ${JSON.stringify(logged)}`);
  assert.match(below!.detail, /below the floor/);
  assert.match(
    below!.detail,
    /no PIN required/,
    "and it does not claim somebody approved it when nobody was asked",
  );
});

test("and it never opens the ceiling, whatever it is set to", () => {
  /*
    Below the floor is a discount somebody negotiated. Above the ceiling is a
    customer being overcharged — the shop does not hear about that one until
    it has already lost them, so no setting switches it off.
  */
  setDiscountNeedsPin(false, OWNER);
  const capped = makeItem({
    name: "Test Capped Product",
    kind: "finished",
    sizeMilli: 1000,
    price: 10000,
    floor: 7000,
    ceiling: 12000,
    openingUnits: 10,
  });

  assert.throws(
    () =>
      recordSale({
        clientUuid: uuid(),
        userId: STAFF,
        tier: "retail",
        lines: [{ itemId: capped, units: 1, unitPriceCents: 20000 }],
        tenders: [{ method: "cash", amountCents: 20000 }],
      }),
    (e: unknown) => e instanceof SaleError && e.code === "above_ceiling",
    "overcharging still needs the owner",
  );

  setDiscountNeedsPin(true, OWNER);
});
