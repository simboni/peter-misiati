/**
 * Reports, day close and export — unit tests.
 *
 * The timezone case is the reason this file exists. A sale rung up at 22:30 in
 * Nairobi is stored as 19:30 UTC; group by the raw UTC date and it still lands
 * on the right day, but a sale at 00:30 EAT is stored as 21:30 UTC the previous
 * day and would be counted on the wrong date. Either way the drawer stops
 * agreeing with the report, and the owner starts accusing staff of theft over an
 * arithmetic bug. So: prove it cannot happen.
 */

import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Must be set before ANY import that touches the database module.
process.env.RIZIKI_DB = join(mkdtempSync(join(tmpdir(), "riziki-reports-")), "test.db");

const { run, get, db } = await import("../src/lib/db.ts");
const {
  dayTotals,
  profitSummary,
  dailyProfit,
  profitPerProduct,
  monthlySales,
  businessLineSplit,
  discountSummary,
  discountsByPerson,
  discountsByItem,
  discountedSales,
  deadStock,
  shrinkageByMonth,
  expenseTotalForMonth,
  csvField,
  csvRow,
  csvText,
  isDatedExport,
  EXPORT_TABLES,
  closeForDate,
  recentCloses,
  expensesForMonth,
  expensesByCategory,
  varianceTone,
  lastMonths,
  monthRange,
  dayRange,
  periodRange,
  describeRange,
  monthEnd,
} = await import("../src/lib/reports.ts");

// ---------------------------------------------------------------- fixture

const OWNER = 1;

/** Insert a completed sale with one line and its tenders, at an explicit UTC time. */
function sale(opts: {
  uuid: string;
  atUtc: string;
  itemId: number | null;
  name: string;
  units: number;
  unitPriceCents: number;
  lineCostCents: number;
  cash?: number;
  mpesa?: number;
  credit?: number;
  /** What the shop was asking, when it differs from what was charged. */
  listPriceCents?: number;
  userId?: number;
}): number {
  const total = opts.units * opts.unitPriceCents;
  const paid = (opts.cash ?? 0) + (opts.mpesa ?? 0);
  const { lastInsertRowid: saleId } = run(
    `INSERT INTO sales (client_uuid, at, user_id, tier, total_cents, paid_cents, status)
     VALUES (?, ?, ?, 'retail', ?, ?, 'completed')`,
    opts.uuid,
    opts.atUtc,
    opts.userId ?? OWNER,
    total,
    paid,
  );
  run(
    `INSERT INTO sale_lines (sale_id, item_id, name_snapshot, units, qty_milli,
                             unit_price_cents, line_total_cents, list_price_cents, cost_cents)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    saleId,
    opts.itemId,
    opts.name,
    opts.units,
    opts.units * 1000,
    opts.unitPriceCents,
    total,
    opts.listPriceCents ?? opts.unitPriceCents,
    opts.lineCostCents,
  );
  for (const [method, amount] of [
    ["cash", opts.cash ?? 0],
    ["mpesa", opts.mpesa ?? 0],
    ["credit", opts.credit ?? 0],
  ] as const) {
    if (amount > 0) {
      run(
        `INSERT INTO payments (sale_id, at, method, amount_cents, user_id)
         VALUES (?, ?, ?, ?, ?)`,
        saleId,
        opts.atUtc,
        method,
        amount,
        OWNER,
      );
    }
  }
  return saleId;
}

before(() => {
  db(); // create the schema in the temp file

  run(`INSERT INTO users (id, name, role, pin_hash) VALUES (1, 'Owner', 'owner', 'x')`);
  run(`INSERT INTO chemicals (id, name, canonical_unit) VALUES (1, 'Ungerol', 'kg')`);

  // A repacked chemical and a finished product — the two business lines.
  run(
    `INSERT INTO items (id, chemical_id, name, kind, canonical_unit, size_milli, unit_label,
                        sellable, price_cents, floor_cents, cost_cents)
     -- cost_cents is per KILOGRAM: KES 760 for the 20 kg pack is KES 38 a kilo.
     -- It used to be the cost of one container, which stopped being answerable
     -- once a chemical could arrive in two different drum sizes.
     VALUES (1, 1, 'Ungerol — 20 kg', 'pack', 'kg', 20000, 'pack', 1, 100000, 85000, 3800)`,
  );
  run(
    `INSERT INTO items (id, name, kind, canonical_unit, size_milli, unit_label,
                        sellable, price_cents, floor_cents, cost_cents)
     VALUES (2, '1 L bottle', 'packaging', 'pcs', 1000, 'bottle', 1, 12000, 8000, 6000)`,
  );
  // Never sold, still on the shelf — dead stock.
  run(
    `INSERT INTO items (id, name, kind, canonical_unit, size_milli, unit_label,
                        sellable, price_cents, floor_cents, cost_cents)
     VALUES (3, '5 L jerrican', 'packaging', 'pcs', 1000, 'jerrican', 1, 13000, 9000, 8000)`,
  );
  run(
    `INSERT INTO stock_movements (item_id, at, delta_milli, reason, user_id)
     VALUES (3, '2026-01-05 08:00:00', 10000, 'opening', 1)`,
  );
});

// ------------------------------------------------- (a) the timezone question

describe("Africa/Nairobi business dates", () => {
  before(() => {
    // 22:30 EAT on 3 Aug 2026 == 19:30 UTC the same day.
    sale({
      uuid: "tz-evening",
      atUtc: "2026-08-03 19:30:00",
      itemId: 1,
      name: "Ungerol — 20 kg",
      units: 1,
      unitPriceCents: 100000,
      lineCostCents: 76000,
      cash: 100000,
    });
    // 00:30 EAT on 4 Aug 2026 == 21:30 UTC on 3 Aug. The trap in the other
    // direction: grouping by raw UTC would drag this onto the 3rd.
    sale({
      uuid: "tz-after-midnight",
      atUtc: "2026-08-03 21:30:00",
      itemId: 1,
      name: "Ungerol — 20 kg",
      units: 2,
      unitPriceCents: 100000,
      lineCostCents: 152000,
      cash: 200000,
    });
  });

  test("a 22:30 Nairobi sale is counted on that business date", () => {
    const d = dayTotals("2026-08-03");
    assert.equal(d.saleCount, 1, "only the 22:30 sale belongs to the 3rd");
    assert.equal(d.salesCents, 100000);
    assert.equal(d.cashInCents, 100000);
    assert.equal(d.expectedCashCents, 100000);
  });

  test("a 22:30 Nairobi sale is NOT counted on the following business date", () => {
    const next = dayTotals("2026-08-04");
    assert.equal(next.saleCount, 1, "the 4th holds only the 00:30 EAT sale");
    assert.equal(next.salesCents, 200000);
    assert.notEqual(next.salesCents, 300000, "the evening sale must not spill into tomorrow");
  });

  test("the profit summary uses the same shop-time grouping", () => {
    const p = profitSummary(dayRange("2026-08-03"));
    assert.equal(p.salesCents, 100000);
    assert.equal(p.cogsCents, 76000);
    assert.equal(p.grossProfitCents, 24000);
  });

  test("monthly sales roll the evening sale into the Nairobi month", () => {
    const months = monthlySales(6, "2026-08-03");
    const aug = months.find((m) => m.ym === "2026-08");
    assert.ok(aug);
    assert.equal(aug.salesCents, 300000, "both August sales, neither lost to a UTC month edge");
    assert.equal(months.length, 6);
    assert.deepEqual(
      months.map((m) => m.ym),
      ["2026-03", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08"],
    );
  });
});

// ------------------------------------------- (b) net profit on a known fixture

describe("net profit = sales − COGS − expenses", () => {
  before(() => {
    // September: two sales and two expenses, all in shop time.
    sale({
      uuid: "sep-1",
      atUtc: "2026-09-10 09:00:00",
      itemId: 1,
      name: "Ungerol — 20 kg",
      units: 3,
      unitPriceCents: 100000, // KES 1,000 each -> KES 3,000
      lineCostCents: 228000, // KES 2,280
      cash: 200000,
      mpesa: 100000,
    });
    sale({
      uuid: "sep-2",
      atUtc: "2026-09-20 14:00:00",
      itemId: 2,
      name: "Laundry Soap 1 L",
      units: 10,
      unitPriceCents: 12000, // KES 120 each -> KES 1,200
      lineCostCents: 60000, // KES 600
      cash: 50000,
      credit: 70000,
    });
    run(
      `INSERT INTO expenses (at, category, amount_cents, method, note, user_id)
       VALUES ('2026-09-11 06:00:00', 'Transport', 45000, 'cash', 'matatu to town', 1)`,
    );
    run(
      `INSERT INTO expenses (at, category, amount_cents, method, note, user_id)
       VALUES ('2026-09-25 12:00:00', 'Airtime', 10000, 'mpesa', '', 1)`,
    );
  });

  test("the September summary reconciles", () => {
    const p = profitSummary(monthRange("2026-09"));
    assert.equal(p.salesCents, 300000 + 120000); // 4,200
    assert.equal(p.cogsCents, 228000 + 60000); // 2,880
    assert.equal(p.grossProfitCents, 420000 - 288000); // 1,320
    assert.equal(p.expensesCents, 45000 + 10000); // 550
    assert.equal(p.netProfitCents, 420000 - 288000 - 55000); // 770
    assert.equal(p.netProfitCents, p.salesCents - p.cogsCents - p.expensesCents);
  });

  test("this month's expense total matches", () => {
    const e = expenseTotalForMonth("2026-09");
    assert.equal(e.totalCents, 55000);
    assert.equal(e.count, 2);
  });

  test("the business-line split separates the chemicals from what they are carried in", () => {
    const split = businessLineSplit(monthRange("2026-09"));
    const chemicals = split.find((s) => s.line === "Chemicals");
    const containers = split.find((s) => s.line === "Containers");
    assert.ok(chemicals && containers);
    assert.equal(chemicals.revenue_cents, 300000);
    assert.equal(chemicals.profit_cents, 72000);
    assert.equal(containers.revenue_cents, 120000);
    assert.equal(containers.profit_cents, 60000);
    assert.equal(Math.round(containers.margin_pct), 50);
  });

  test("day close only counts cash, never M-Pesa or credit", () => {
    const d = dayTotals("2026-09-20");
    assert.equal(d.cashInCents, 50000);
    assert.equal(d.creditCents, 70000);
    assert.equal(d.mpesaCents, 0);
    assert.equal(d.expectedCashCents, 50000, "nothing was paid out in cash that day");

    const withExpense = dayTotals("2026-09-11");
    assert.equal(withExpense.expenseCashCents, 45000);
    assert.equal(withExpense.expectedCashCents, -45000, "cash left the drawer, none came in");
  });
});

// ---------------------------------- (c) snapshotted price survives a re-price

describe("profit per product uses the snapshot, not today's price list", () => {
  test("changing an item's price afterwards does not rewrite history", () => {
    const before = profitPerProduct(monthRange("2026-09"));
    const soapBefore = before.find((r) => r.name === "Laundry Soap 1 L");
    assert.ok(soapBefore);
    assert.equal(soapBefore.revenue_cents, 120000);
    assert.equal(soapBefore.cost_cents, 60000);
    assert.equal(soapBefore.unit_price_cents, 12000);

    // The owner doubles the shelf price and re-costs the item today.
    run(`UPDATE items SET price_cents = 24000, cost_cents = 20000 WHERE id = 2`);

    const after = profitPerProduct(monthRange("2026-09"));
    const soapAfter = after.find((r) => r.name === "Laundry Soap 1 L");
    assert.ok(soapAfter);
    assert.equal(soapAfter.revenue_cents, 120000, "September revenue must not follow the new price");
    assert.equal(soapAfter.cost_cents, 60000, "September cost must not follow the new cost");
    assert.equal(soapAfter.unit_price_cents, 12000, "the snapshotted unit price is what was charged");
    assert.equal(soapAfter.profit_cents, 60000);
    assert.equal(Math.round(soapAfter.margin_pct), 50);

    // And the month's headline profit is unchanged too.
    const p = profitSummary(monthRange("2026-09"));
    assert.equal(p.netProfitCents, 77000);
  });

  test("products are ranked by profit, biggest first", () => {
    const rows = profitPerProduct(monthRange("2026-09"));
    assert.equal(rows[0].name, "Ungerol — 20 kg");
    assert.ok(rows[0].profit_cents >= rows[1].profit_cents);
  });
});

// ------------------------------------------------------------ (d) CSV escaping

describe("discounts given", () => {
  /*
    Haggling, reported.

    Two attendants, one month, one chemical argued down and one sold at the
    asking price — enough to check that the figures separate the two, attribute
    them to the right person, and measure the concession against the price that
    was being asked at the time rather than against whatever the shelf says now.
  */
  before(() => {
    run(`INSERT INTO users (id, name, role, pin_hash) VALUES (2, 'Grace', 'staff', 'x')`);
    run(`INSERT INTO users (id, name, role, pin_hash) VALUES (3, 'Peter', 'staff', 'x')`);

    // Grace: asked 1,000 a pack, agreed 900, twice.
    sale({
      uuid: "disc-grace-1", atUtc: "2026-11-04 09:00:00", itemId: 1, name: "Ungerol — 20 kg",
      units: 2, unitPriceCents: 90000, listPriceCents: 100000, lineCostCents: 152000,
      cash: 180000, userId: 2,
    });
    // Peter: asked 1,000, agreed 950, once.
    sale({
      uuid: "disc-peter-1", atUtc: "2026-11-05 09:00:00", itemId: 1, name: "Ungerol — 20 kg",
      units: 1, unitPriceCents: 95000, listPriceCents: 100000, lineCostCents: 76000,
      cash: 95000, userId: 3,
    });
    // Peter again, at the asking price. Must not appear as a discount.
    sale({
      uuid: "disc-peter-2", atUtc: "2026-11-06 09:00:00", itemId: 2, name: "1 L bottle",
      units: 4, unitPriceCents: 12000, lineCostCents: 24000, cash: 48000, userId: 3,
    });
  });

  test("the month's total is what was asked less what was charged", () => {
    const d = discountSummary(monthRange("2026-11"));
    // Grace 2 × 100 off, Peter 1 × 50 off.
    assert.equal(d.discountCents, 25000);
    // 2 packs + 1 pack at 1,000, plus 4 bottles at 120 = 348,000 asked.
    assert.equal(d.atListCents, 348000);
    assert.equal(Math.round(d.pct * 10) / 10, 7.2);
    assert.equal(d.lines, 2, "two lines were cut; the bottles were not");
  });

  test("a price above the floor is a discount but not an override", () => {
    // 900 and 950 both clear the 850 floor, so nobody needed the owner's PIN.
    assert.equal(discountSummary(monthRange("2026-11")).belowFloorLines, 0);
  });

  test("it is attributed to whoever agreed it", () => {
    const rows = discountsByPerson(monthRange("2026-11"));
    assert.equal(rows.length, 2, "only the two who discounted");
    assert.deepEqual(rows.map((r) => r.user_name), ["Grace", "Peter"], "biggest first");

    const grace = rows[0];
    assert.equal(grace.discount_cents, 20000);
    assert.equal(grace.at_list_cents, 200000);
    assert.equal(grace.lines, 1);
    assert.equal(grace.sales, 1);

    assert.equal(rows[1].discount_cents, 5000);
  });

  test("and to the item that was argued down", () => {
    const rows = discountsByItem(monthRange("2026-11"));
    assert.equal(rows.length, 1, "only Ungerol was haggled over");
    assert.equal(rows[0].name, "Ungerol — 20 kg");
    assert.equal(rows[0].discount_cents, 25000);
    assert.equal(rows[0].lines, 2);
  });

  test("the bills carry their own figure, newest first", () => {
    const bills = discountedSales(monthRange("2026-11"));
    assert.deepEqual(bills.map((b) => b.discount_cents), [5000, 20000]);
    assert.equal(bills[0].user_name, "Peter");
    assert.equal(bills[1].user_name, "Grace");
  });

  test("a month with no haggling reports nothing rather than zero rows of noise", () => {
    const d = discountSummary(monthRange("2026-10"));
    assert.equal(d.discountCents, 0);
    assert.equal(d.lines, 0);
    assert.equal(d.pct, 0, "no divide-by-zero when nothing was sold");
    assert.deepEqual(discountsByPerson(monthRange("2026-10")), []);
  });

  test("a voided sale takes its discount with it", () => {
    const id = sale({
      uuid: "disc-voided", atUtc: "2026-11-07 09:00:00", itemId: 1, name: "Ungerol — 20 kg",
      units: 5, unitPriceCents: 50000, listPriceCents: 100000, lineCostCents: 380000,
      cash: 250000, userId: 2,
    });
    run(`UPDATE sales SET status = 'voided' WHERE id = ?`, id);

    // The 2,500 that sale would have added is not in the month's figure.
    assert.equal(discountSummary(monthRange("2026-11")).discountCents, 25000);
  });
});

describe("CSV escaping", () => {
  test("a field containing a comma is quoted", () => {
    assert.equal(csvField("Njeri, Mama"), '"Njeri, Mama"');
  });

  test("a field containing a double quote is quoted and the quote doubled", () => {
    assert.equal(csvField('He said "cheap"'), '"He said ""cheap"""');
  });

  test("newlines are quoted so a note cannot start a new record", () => {
    assert.equal(csvField("line one\nline two"), '"line one\nline two"');
    assert.equal(csvField("carriage\r\nreturn"), '"carriage\r\nreturn"');
  });

  test("ordinary fields are left alone and empties stay empty", () => {
    assert.equal(csvField("Rent"), "Rent");
    assert.equal(csvField(1250), "1250");
    assert.equal(csvField(null), "");
    assert.equal(csvField(undefined), "");
  });

  test("a row keeps its column count when fields contain separators", () => {
    const row = csvRow(["Njeri, Mama", 'He said "cheap"', 42]);
    assert.equal(row, '"Njeri, Mama","He said ""cheap""",42\r\n');
  });

  test("an exported expense with a comma and a quote round-trips", () => {
    run(
      `INSERT INTO expenses (at, category, amount_cents, method, note, user_id)
       VALUES ('2026-09-26 10:00:00', 'Other', 30000, 'cash', ?, 1)`,
      'jerricans, caps and a "spare" tap',
    );
    const csv = csvText("expenses");
    assert.match(csv, /^id,business_date,at_nairobi,category,amount_kes,method,note,entered_by\r\n/);
    assert.ok(csv.includes('"jerricans, caps and a ""spare"" tap"'));
    // One header + three expenses, no record split by the embedded comma.
    assert.equal(csv.trimEnd().split("\r\n").length, 4);
    // Nairobi date, not UTC.
    assert.ok(csv.includes("2026-09-26,2026-09-26 13:00:00"));
  });

  /*
    Exporting a slice of time rather than the whole book.

    This is not only convenience. "Send me the sales" used to mean every sale
    the shop has ever made, because whole-table was the only export there was —
    so answering a question about one Tuesday meant handing the whole record
    over. The range decides what leaves the shop.
  */
  test("a dated export holds the days asked for and no others", () => {
    const rows = (csv: string) => csv.trimEnd().split("\r\n").slice(1);

    const everything = rows(csvText("expenses"));
    const oneDay = rows(csvText("expenses", { from: "2026-09-26", to: "2026-09-26" }));

    assert.ok(everything.length > oneDay.length, "the slice is smaller than the book");
    assert.ok(oneDay.length > 0, "and it is not empty");
    for (const r of oneDay) {
      assert.ok(r.includes("2026-09-26"), `a row outside the window got through: ${r}`);
    }
  });

  test("a window with nothing in it exports a header and no rows", () => {
    // Not an empty file: a spreadsheet with no header is a spreadsheet nobody
    // can read, and "no rows" is itself an answer worth being able to see.
    const csv = csvText("sales", { from: "1900-01-01", to: "1900-01-02" });
    assert.equal(csv.trimEnd().split("\r\n").length, 1);
    assert.match(csv, /^id,invoice_no,business_date/);
  });

  test("the window is read in shop time, like every other date here", () => {
    // 2026-09-26 13:00 Nairobi is 10:00 UTC; the expense above was written at
    // 10:00 UTC and belongs to the 26th. A UTC comparison would agree here and
    // disagree after 21:00, which is the failure that never shows up in a test
    // written at midday.
    run(
      `INSERT INTO expenses (at, category, amount_cents, method, note, user_id)
       VALUES ('2026-09-26 21:30:00', 'Other', 1000, 'cash', 'late night airtime', 1)`,
    );
    const csv = csvText("expenses", { from: "2026-09-27", to: "2026-09-27" });
    assert.ok(csv.includes("late night airtime"), "21:30 UTC is half past midnight on the 27th");
    assert.ok(
      !csvText("expenses", { from: "2026-09-26", to: "2026-09-26" }).includes("late night airtime"),
      "and it is not on the 26th",
    );
  });

  test("a snapshot ignores a range rather than returning nothing", () => {
    // The shelf and the customer list are what is true now. A date range over
    // either would be a claim nobody could check, so it is not offered — and
    // silently returning an empty file would be the worst of both.
    assert.equal(isDatedExport("stock"), false);
    assert.equal(isDatedExport("customers"), false);
    assert.equal(isDatedExport("sales"), true);

    const withRange = csvText("stock", { from: "1900-01-01", to: "1900-01-02" });
    assert.equal(withRange, csvText("stock"), "the same file either way");
    assert.ok(withRange.trimEnd().split("\r\n").length > 1, "and it is not empty");
  });

  test("every export still runs, dated and undated", () => {
    // The date clause is spliced into twelve hand-written queries. One of them
    // landing in the wrong place is a SQL error the moment somebody presses
    // Excel, and nowhere before that.
    for (const table of EXPORT_TABLES) {
      assert.doesNotThrow(() => csvText(table), `${table} undated`);
      assert.doesNotThrow(
        () => csvText(table, { from: "2026-09-01", to: "2026-09-30" }),
        `${table} dated`,
      );
    }
  });

  test("every export table produces a header even when empty", () => {
    for (const table of EXPORT_TABLES) {
      const csv = csvText(table);
      assert.ok(csv.length > 0, `${table} produced nothing`);
      const header = csv.split("\r\n")[0];
      assert.ok(/(^|_)id(,|$)/.test(header.split(",")[0]), `${table} header lacks an id column`);
    }
  });

  test("sale line detail exports with item, price and cost", () => {
    const csv = csvText("sale_lines");
    assert.match(csv, /^id,sale_id,invoice_no,business_date,item,units,qty,unit_price_kes,line_total_kes,cost_kes,sale_status\r\n/);
    assert.ok(csv.includes("Ungerol"), "line names are present");
  });

  test("payments export carries method and amount for reconciliation", () => {
    const csv = csvText("payments");
    assert.ok(csv.split("\r\n")[0].includes("mpesa_code"));
    assert.ok(csv.includes("cash") || csv.includes("mpesa"), "tenders are present");
  });

  test("the price history exports both prices, not the difference", () => {
    run(
      `INSERT INTO price_changes (at, item_id, old_price, new_price, user_id, source, note)
       VALUES ('2026-09-26 10:00:00', 1, 22000, 24000, 1, 'admin', 'supplier put it up')`,
    );
    const csv = csvText("price_changes");
    const header = csv.split("\r\n")[0];
    assert.ok(header.includes("old_price_kes"), "the price in force is exported");
    assert.ok(header.includes("new_price_kes"), "the price it moved to is exported");
    // 220 -> 240 is a 20 shilling rise. All three are present: an accountant
    // asked what a thing cost in March needs the number, not the delta.
    assert.ok(csv.includes(",220.00,240.00,20.00,"), csv);
    assert.ok(csv.includes("supplier put it up"), "the reason survives");
    assert.ok(csv.includes("admin"), "where it was changed survives");
  });

  test("the activity log exports with a name against every action", () => {
    run(
      `INSERT INTO audit_log (at, user_id, action, entity, entity_id, detail)
       VALUES ('2026-09-26 10:00:00', 1, 'price_override_below_floor', 'sale', 7, 'sold at 180')`,
    );
    const csv = csvText("activity");
    assert.match(csv, /^id,business_date,at_nairobi,who,action,about,about_id,detail\r\n/);
    assert.ok(csv.includes("price_override_below_floor"), "the action survives");
    assert.ok(csv.includes("sold at 180"), "the detail survives");
    // Nairobi, not UTC — the same rule the rest of the exports follow.
    assert.ok(csv.includes("2026-09-26,2026-09-26 13:00:00"), csv);
  });

  test("the shelf is valued by what is on it, not by how many drums it is in", () => {
    /*
      The cost on file is per kilogramme, litre or piece — never per drum. This
      column multiplied it by the number of DRUMS, which valued 587 kg of
      Ungerol at 1,263 shillings instead of 214,822. Nothing looked wrong on the
      row; the mistake only shows if somebody adds the column up.
    */
    run(
      `INSERT INTO items (chemical_id, name, kind, canonical_unit, size_milli, unit_label,
                          sellable, price_basis, price_cents, cost_cents)
       VALUES (NULL, 'VALUED DRUM', 'bulk', 'kg', 170000, 'drum', 1, 'unit', 39500, 36542)`,
    );
    run(
      `INSERT INTO stock_movements (item_id, at, delta_milli, reason, user_id)
       SELECT id, '2026-09-20 09:00:00', 340000, 'purchase', 1
         FROM items WHERE name = 'VALUED DRUM'`,
    );

    const row = csvText("stock")
      .split("\n")
      .find((l) => l.includes("VALUED DRUM"))!;
    // 340 kg at 365.42 a kilo is 124,242.80 — not 2 drums at 365.42, which is 730.84.
    assert.ok(row.includes("124242.80"), row);
    assert.ok(!row.includes("730.84"), "and not the two-drums figure");
  });

  test("the stock ledger exports with reasons and quantities in real units", () => {
    const csv = csvText("movements");
    assert.ok(csv.includes("opening"), "opening movements are present");
    // delta shown in kg/L, not milli: the 10 kg opening is 10.000, not 10000.
    assert.ok(csv.includes(",10.000,"), "quantities are converted from milli");
  });
});

// -------------------------------------------------------- the close itself

describe("saving a day close", () => {
  /** The exact statement the server action runs, so the upsert is under test. */
  function close(date: string, expected: number, counted: number, note = "") {
    run(
      `INSERT INTO day_closes (business_date, expected_cash_cents, counted_cash_cents,
                               variance_cents, mpesa_cents, credit_cents, note, closed_by)
       VALUES (?, ?, ?, ?, 0, 0, ?, 1)
       ON CONFLICT (business_date) DO UPDATE SET
         expected_cash_cents = excluded.expected_cash_cents,
         counted_cash_cents  = excluded.counted_cash_cents,
         variance_cents      = excluded.variance_cents,
         note                = excluded.note,
         closed_by           = excluded.closed_by,
         closed_at           = datetime('now')`,
      date,
      expected,
      counted,
      counted - expected,
      note,
    );
  }

  test("a close is recorded against the person who counted", () => {
    close("2026-09-20", 50000, 49500, "one 5 shilling coin missing");
    const row = closeForDate("2026-09-20");
    assert.ok(row);
    assert.equal(row.variance_cents, -500);
    assert.equal(row.closed_by_name, "Owner");
  });

  test("re-counting the same day replaces it rather than adding a second row", () => {
    close("2026-09-20", 50000, 50000, "found it");
    const row = closeForDate("2026-09-20");
    assert.ok(row);
    assert.equal(row.variance_cents, 0);
    assert.equal(row.note, "found it");
    assert.equal(recentCloses(7).filter((c) => c.business_date === "2026-09-20").length, 1);
  });

  test("recent closes come back newest first, so a run of shortages is visible", () => {
    close("2026-09-18", 30000, 28000);
    close("2026-09-19", 40000, 37000);
    const rows = recentCloses(7);
    assert.deepEqual(
      rows.slice(0, 3).map((r) => r.business_date),
      ["2026-09-20", "2026-09-19", "2026-09-18"],
    );
    assert.ok(rows.length <= 7);
  });
});

// -------------------------------------------------------------- odds and ends

describe("supporting helpers", () => {
  test("dead stock finds items with stock and no recent sale, valued at cost", () => {
    const rows = deadStock(60);
    const jerrican = rows.find((r) => r.name === "5 L jerrican");
    assert.ok(jerrican, "an item never sold but still in stock is dead stock");
    assert.equal(jerrican.qty_milli, 10000);
    assert.equal(jerrican.value_cents, 80000, "10 jerricans at KES 80 cost");
    assert.equal(jerrican.last_sold_at, null);
  });

  test("shrinkage values what the count missed, at cost, by Nairobi month", () => {
    run(
      `INSERT INTO stock_movements (item_id, at, delta_milli, reason, user_id, note)
       VALUES (1, '2026-09-30 21:30:00', -20000, 'stocktake', 1, 'count short by one pack')`,
    );
    const rows = shrinkageByMonth(6, "2026-09-15");
    const sep = rows.find((r) => r.ym === "2026-09");
    assert.ok(sep);
    // 21:30 UTC on the 30th is 00:30 EAT on 1 October — it belongs to October.
    assert.equal(sep.milli, 0, "a movement after midnight EAT is not September's");

    const oct = shrinkageByMonth(6, "2026-10-15").find((r) => r.ym === "2026-10");
    assert.ok(oct);
    assert.equal(oct.milli, -20000);
    assert.equal(oct.value_cents, -76000, "one 20 kg pack at KES 760 cost");
  });

  test("variance tone escalates with the size of the gap", () => {
    assert.equal(varianceTone(0), "good");
    assert.equal(varianceTone(-200), "good"); // KES 2 — rounding
    assert.equal(varianceTone(-5000), "warn"); // KES 50
    assert.equal(varianceTone(-50000), "bad"); // KES 500
    assert.equal(varianceTone(50000), "bad", "a surplus is as suspicious as a shortage");
  });

  test("the month's expense list is in shop time and grouped by category", () => {
    const rows = expensesForMonth("2026-09");
    assert.ok(rows.length >= 2);
    assert.ok(rows.every((r) => r.business_date.startsWith("2026-09")));
    // Newest first — the entry the owner just made is at the top.
    assert.ok(rows[0].at >= rows[rows.length - 1].at);

    const cats = expensesByCategory("2026-09");
    assert.ok(cats.length >= 2);
    assert.ok(
      cats.every((c, i) => i === 0 || cats[i - 1].total_cents >= c.total_cents),
      "categories are ordered by spend",
    );
  });

  test("month helpers cope with year boundaries and February", () => {
    assert.deepEqual(lastMonths(3, "2026-01-15"), ["2025-11", "2025-12", "2026-01"]);
    assert.equal(monthEnd("2026-02"), "2026-02-28");
    assert.equal(monthEnd("2028-02"), "2028-02-29");
    assert.deepEqual(monthRange("2026-04"), { from: "2026-04-01", to: "2026-04-30" });
  });
});


// ------------------------------------------------------------- the period

/*
  The named periods.

  Worth testing because every figure on the reports screen is read through one
  of them: a week that starts on the wrong day moves money between two reports
  and neither of them is wrong on its face.
*/

test("today is one day, and the week runs from Monday", () => {
  // 2026-08-25 is a Tuesday.
  assert.deepEqual(periodRange("today", "2026-08-25"), { from: "2026-08-25", to: "2026-08-25" });
  assert.deepEqual(periodRange("week", "2026-08-25"), { from: "2026-08-24", to: "2026-08-25" });
});

test("a Sunday belongs to the week that started six days earlier, not to the next one", () => {
  // 2026-08-30 is a Sunday. Counting back to Monday is six days, not zero.
  assert.deepEqual(periodRange("week", "2026-08-30"), { from: "2026-08-24", to: "2026-08-30" });
});

test("this month runs to today; last month is the whole of it", () => {
  assert.deepEqual(periodRange("month", "2026-08-25"), { from: "2026-08-01", to: "2026-08-25" });
  assert.deepEqual(periodRange("last-month", "2026-08-25"), { from: "2026-07-01", to: "2026-07-31" });
  assert.deepEqual(periodRange("year", "2026-08-25"), { from: "2026-01-01", to: "2026-08-25" });
});

test("last month from January is December of the year before", () => {
  assert.deepEqual(periodRange("last-month", "2026-01-14"), { from: "2025-12-01", to: "2025-12-31" });
});

test("two dates typed backwards are read as a range, not as an empty one", () => {
  assert.deepEqual(periodRange("custom", "2026-08-25", "2026-08-20", "2026-08-10"), {
    from: "2026-08-10",
    to: "2026-08-20",
  });
});

test("a period is described the way somebody would say it out loud", () => {
  assert.equal(describeRange({ from: "2026-08-25", to: "2026-08-25" }), "25 Aug 2026");
  assert.equal(describeRange({ from: "2026-08-01", to: "2026-08-25" }), "1 – 25 Aug 2026");
  assert.equal(describeRange({ from: "2026-07-28", to: "2026-08-03" }), "28 Jul – 3 Aug 2026");
  assert.equal(describeRange({ from: "2025-12-30", to: "2026-01-02" }), "30 Dec 2025 – 2 Jan 2026");
});

// ----------------------------------------------- the books, and unknown costs

describe("where the books start", () => {
  /*
    The shop was set up, trialled, emptied and set up again. Nothing is ever
    deleted here, so the trial's sales are still in the ledger — and a practice
    sale at a practice price is pure invented margin. Averaged into a real
    month it is exactly what an owner means by "these figures are wrong".
  */
  const day = "2026-03-11";
  const trialDay = "2026-03-02";

  before(() => {
    run(`DELETE FROM settings WHERE key = 'books_start'`);
    sale({
      uuid: "books-trial",
      atUtc: `${trialDay} 09:00:00`,
      itemId: 1,
      name: "Ungerol — 20 kg",
      units: 5,
      unitPriceCents: 100000,
      lineCostCents: 0, // a trial sale: nobody had entered a cost yet
    });
    sale({
      uuid: "books-real",
      atUtc: `${day} 09:00:00`,
      itemId: 1,
      name: "Ungerol — 20 kg",
      units: 1,
      unitPriceCents: 100000,
      lineCostCents: 76000,
      cash: 100000,
    });
  });

  test("with no start date, the trial run is counted — which is the complaint", () => {
    run(`DELETE FROM settings WHERE key = 'books_start'`);
    const march = profitSummary({ from: "2026-03-01", to: "2026-03-31" });
    assert.equal(march.salesCents, 600000, "five practice sales plus one real one");
  });

  test("set the start date and the trial falls outside every report", () => {
    run(
      `INSERT INTO settings (key, value) VALUES ('books_start', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      day,
    );

    const march = profitSummary({ from: "2026-03-01", to: "2026-03-31" });
    assert.equal(march.salesCents, 100000, "only the trading that happened on the books");
    assert.equal(march.cogsCents, 76000, "and only its cost");

    // A range that ends before the books start has nothing in it at all.
    const before = profitSummary({ from: "2026-02-01", to: "2026-02-28" });
    assert.equal(before.salesCents, 0);
    assert.equal(before.saleCount, 0);

    // The product list is held to the same line, or the rows would not add up
    // to the total above.
    const products = profitPerProduct({ from: "2026-03-01", to: "2026-03-31" });
    const ungerol = products.find((p) => p.item_id === 1);
    assert.equal(ungerol?.revenue_cents, 100000);
  });

  test("a sale with no cost price recorded is named, not counted as pure profit", () => {
    // The real case: the delivery note was in the driver's pocket, the goods
    // were entered without a price, and everything sold from them carries a
    // cost of zero. Zero cost is an unknown, not a free sale.
    run(
      `INSERT INTO settings (key, value) VALUES ('books_start', '2026-04-01')
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    );
    sale({
      uuid: "books-nocost",
      atUtc: "2026-04-06 09:00:00",
      itemId: 1, // cost_cents 3800 a kilo on the item, 20 kg to the pack
      name: "Ungerol — 20 kg",
      units: 1,
      unitPriceCents: 100000,
      lineCostCents: 0,
      cash: 100000,
    });

    const april = profitSummary({ from: "2026-04-01", to: "2026-04-30" });
    assert.equal(april.salesCents, 100000);
    // The fixture's line is one kilogramme, so today's 3,800 a kilo is the cost.
    assert.equal(april.cogsCents, 3800, "valued at what that product costs today");
    assert.equal(april.estimatedCostCents, 3800, "and the screen is told how much was estimated");
    assert.equal(april.uncostedSalesCents, 0, "nothing here is a complete unknown");

    const row = profitPerProduct({ from: "2026-04-01", to: "2026-04-30" }).find(
      (p) => p.item_id === 1,
    )!;
    assert.equal(row.estimated, true, "the row says the margin rests on an estimate");
    assert.equal(row.uncosted, false);

    // And a product with no cost anywhere is the one that must never read 100%.
    run(`UPDATE items SET cost_cents = 0 WHERE id = 2`);
    sale({
      uuid: "books-unknown",
      atUtc: "2026-04-07 09:00:00",
      itemId: 2,
      name: "1 L bottle",
      units: 10,
      unitPriceCents: 12000,
      lineCostCents: 0,
      cash: 120000,
    });
    const after = profitSummary({ from: "2026-04-01", to: "2026-04-30" });
    assert.equal(after.uncostedSalesCents, 120000, "said out loud, in shillings");
    const bottle = profitPerProduct({ from: "2026-04-01", to: "2026-04-30" }).find(
      (p) => p.item_id === 2,
    )!;
    assert.equal(bottle.uncosted, true);
  });

  test("the books are put back for the rest of the suite", () => {
    run(`DELETE FROM settings WHERE key = 'books_start'`);
    run(`UPDATE items SET cost_cents = 6000 WHERE id = 2`);
    assert.ok(true);
  });
});

// ------------------------------------------------------------ day by day

describe("profit, one line per day", () => {
  /*
    A month's total answers "did we make money" and nothing else. The question
    actually asked of the screen is "which days" — a Tuesday that lost money is
    a Tuesday with an explanation, and a month lumped into one figure hides
    every one of them.
  */
  before(() => {
    run(`DELETE FROM settings WHERE key = 'books_start'`);
    sale({
      uuid: "dbd-1",
      atUtc: "2026-05-04 09:00:00",
      itemId: 1,
      name: "Ungerol — 20 kg",
      units: 2,
      unitPriceCents: 100000,
      lineCostCents: 76000,
      cash: 200000,
    });
    sale({
      uuid: "dbd-2",
      atUtc: "2026-05-04 15:00:00",
      itemId: 1,
      name: "Ungerol — 20 kg",
      units: 1,
      unitPriceCents: 100000,
      lineCostCents: 38000,
      cash: 100000,
    });
    sale({
      uuid: "dbd-3",
      atUtc: "2026-05-06 11:00:00",
      itemId: 1,
      name: "Ungerol — 20 kg",
      units: 1,
      unitPriceCents: 90000,
      lineCostCents: 76000,
      cash: 90000,
    });
    run(
      `INSERT INTO expenses (at, category, amount_cents, method, note, user_id)
       VALUES ('2026-05-06 12:00:00', 'Transport', 40000, 'cash', 'matatu', 1)`,
    );
  });

  test("each trading day stands on its own, newest first", () => {
    const days = dailyProfit({ from: "2026-05-01", to: "2026-05-31" });
    const byDate = new Map(days.map((d) => [d.date, d]));

    const four = byDate.get("2026-05-04")!;
    assert.equal(four.saleCount, 2, "two sales that day");
    assert.equal(four.salesCents, 300000);
    assert.equal(four.cogsCents, 114000);
    assert.equal(four.grossProfitCents, 186000);
    assert.equal(four.expensesCents, 0);
    assert.equal(four.netProfitCents, 186000);

    // The 6th: one thin sale and a matatu fare, which is the day that is worth
    // being able to see on its own.
    const six = byDate.get("2026-05-06")!;
    assert.equal(six.salesCents, 90000);
    assert.equal(six.cogsCents, 76000);
    assert.equal(six.expensesCents, 40000);
    assert.equal(six.netProfitCents, -26000, "a day can lose money, and must say so");

    assert.deepEqual(
      days.map((d) => d.date),
      ["2026-05-06", "2026-05-04"],
      "newest first, and a day with nothing on it has no line at all",
    );
  });

  test("the days add up to the period, or one of the two is lying", () => {
    const range = { from: "2026-05-01", to: "2026-05-31" };
    const days = dailyProfit(range);
    const month = profitSummary(range);

    const sum = (pick: (d: (typeof days)[number]) => number) =>
      days.reduce((n, d) => n + pick(d), 0);

    assert.equal(sum((d) => d.salesCents), month.salesCents);
    assert.equal(sum((d) => d.cogsCents), month.cogsCents);
    assert.equal(sum((d) => d.expensesCents), month.expensesCents);
    assert.equal(sum((d) => d.netProfitCents), month.netProfitCents);
  });

  test("the books-start date holds here too", () => {
    run(
      `INSERT INTO settings (key, value) VALUES ('books_start', '2026-05-05')
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    );
    const days = dailyProfit({ from: "2026-05-01", to: "2026-05-31" });
    assert.deepEqual(days.map((d) => d.date), ["2026-05-06"], "before the books, nothing is counted");
    run(`DELETE FROM settings WHERE key = 'books_start'`);
  });
});

/**
 * A refund is money leaving the drawer.
 *
 * The till was already told that goods can come back; the evening count was
 * not. Until this, an attendant who handed back KES 3,800 in cash was asked
 * at close to explain a KES 3,800 shortage the system itself had created —
 * the fastest possible way to teach a shop that the day close lies.
 */
describe("returns reach the evening count", () => {
  const DAY = "2026-10-14";
  let cashSale = 0;
  let creditSale = 0;

  before(() => {
    // 14 Oct 2026, 11:00 EAT.
    cashSale = sale({
      uuid: "ref-cash",
      atUtc: "2026-10-14 08:00:00",
      itemId: 1,
      name: "Ungerol — 20 kg",
      units: 2,
      unitPriceCents: 100000,
      lineCostCents: 152000,
      cash: 200000,
    });
    creditSale = sale({
      uuid: "ref-credit",
      atUtc: "2026-10-14 08:30:00",
      itemId: 1,
      name: "Ungerol — 20 kg",
      units: 2,
      unitPriceCents: 100000,
      lineCostCents: 152000,
      cash: 50000,
    });
  });

  test("before anything comes back, the drawer expects every shilling taken", () => {
    const d = dayTotals(DAY);
    assert.equal(d.cashInCents, 250000);
    assert.equal(d.expectedCashCents, 250000);
    assert.equal(d.returnedCents, 0);
    assert.equal(d.creditCents, 150000, "the part-paid sale left KES 1,500 owing");
  });

  test("cash handed back comes off what the count should find", () => {
    run(
      `INSERT INTO returns (sale_id, at, user_id, reason, refund_cents, credit_cents, method)
       VALUES (?, '2026-10-14 12:00:00', 1, 'wrong grade', 100000, 0, 'cash')`,
      cashSale,
    );
    const d = dayTotals(DAY);
    assert.equal(d.refundCashCents, 100000);
    assert.equal(
      d.expectedCashCents,
      150000,
      "KES 2,500 taken less the KES 1,000 handed back",
    );
    assert.equal(d.cashInCents, 250000, "what was taken does not change — only what is left");
    assert.equal(d.returnedCents, 100000);
  });

  test("an M-Pesa refund nets off the phone money, and leaves the drawer alone", () => {
    run(
      `INSERT INTO returns (sale_id, at, user_id, reason, refund_cents, credit_cents, method)
       VALUES (?, '2026-10-14 13:00:00', 1, 'leaking drum', 30000, 0, 'mpesa')`,
      cashSale,
    );
    const d = dayTotals(DAY);
    assert.equal(d.refundMpesaCents, 30000);
    assert.equal(d.mpesaNetCents, d.mpesaCents - 30000);
    assert.equal(d.expectedCashCents, 150000, "a phone refund takes nothing out of the till");
  });

  test("a credit moves no money, but does reduce what is owed", () => {
    const before = dayTotals(DAY);
    run(
      `INSERT INTO returns (sale_id, at, user_id, reason, refund_cents, credit_cents, method)
       VALUES (?, '2026-10-14 14:00:00', 1, 'over-supplied', 0, 40000, NULL)`,
      creditSale,
    );
    const d = dayTotals(DAY);
    assert.equal(d.expectedCashCents, before.expectedCashCents, "nothing left the drawer");
    assert.equal(d.mpesaNetCents, before.mpesaNetCents);
    assert.equal(
      d.creditCents,
      before.creditCents - 40000,
      "the customer owes KES 400 less than before",
    );
    assert.equal(d.returnedCents, before.returnedCents + 40000);
  });

  test("a return on another day does not touch tonight's count", () => {
    run(
      `INSERT INTO returns (sale_id, at, user_id, reason, refund_cents, credit_cents, method)
       VALUES (?, '2026-10-15 09:00:00', 1, 'brought back next morning', 70000, 0, 'cash')`,
      cashSale,
    );
    assert.equal(dayTotals(DAY).expectedCashCents, 150000, "the 14th is settled and stays settled");
    assert.equal(
      dayTotals("2026-10-15").refundCashCents,
      70000,
      "it comes out of the 15th's drawer, where the money actually left",
    );
  });
});

/**
 * Profit, when the goods come back.
 *
 * The sale stands as written — that is what an append-only ledger is for —
 * so the return has to be subtracted alongside it. Revenue always comes off.
 * Cost comes off only when the goods did come back, and that single condition
 * is what separates a reversed sale from destroyed stock.
 *
 * Each case gets its own day and its own sale. Nothing is cleaned up between
 * them because nothing can be: `returns_no_delete` refuses, which is the
 * point of it. Tests that need a blank slate ask for a different date.
 */
describe("a return takes its profit back out", () => {
  /** A sale of one drum at 1,000 costing 760, and a return against it. */
  function soldAndReturned(opts: {
    day: string;
    uuid: string;
    restock: boolean;
    refundCents?: number;
  }) {
    const saleId = sale({
      uuid: opts.uuid,
      atUtc: `${opts.day} 07:00:00`,
      itemId: 1,
      name: "Ungerol — 20 kg",
      units: 1,
      unitPriceCents: 100000,
      lineCostCents: 76000,
      cash: 100000,
    });
    const refund = opts.refundCents ?? 100000;
    const cost = Math.round(76000 * (refund / 100000));
    const { lastInsertRowid: rid } = run(
      `INSERT INTO returns (sale_id, at, user_id, reason, refund_cents, credit_cents, method)
       VALUES (?, ?, 1, 'came back', ?, 0, 'cash')`,
      saleId,
      `${opts.day} 10:00:00`,
      refund,
    );
    run(
      `INSERT INTO return_lines (return_id, sale_line_id, item_id, units, qty_milli,
                                 refund_cents, cost_cents, restock, condition)
       VALUES (?, (SELECT id FROM sale_lines WHERE sale_id = ?), 1, 1, 1000, ?, ?, ?, '')`,
      rid,
      saleId,
      refund,
      cost,
      opts.restock ? 1 : 0,
    );
    return saleId;
  }

  test("a day with no return still earns its margin", () => {
    sale({
      uuid: "profit-clean",
      atUtc: "2026-12-02 07:00:00",
      itemId: 1,
      name: "Ungerol — 20 kg",
      units: 1,
      unitPriceCents: 100000,
      lineCostCents: 76000,
      cash: 100000,
    });
    const p = profitSummary(dayRange("2026-12-02"));
    assert.equal(p.salesCents, 100000);
    assert.equal(p.cogsCents, 76000);
    assert.equal(p.grossProfitCents, 24000);
    assert.equal(p.returnedCents, 0, "nothing came back on the 2nd");
  });

  test("a drum that goes back on the shelf reverses the margin and nothing else", () => {
    soldAndReturned({ day: "2026-12-05", uuid: "profit-restock", restock: true });
    const p = profitSummary(dayRange("2026-12-05"));
    assert.equal(p.salesCents, 0, "the shop kept none of the money");
    assert.equal(p.cogsCents, 0, "and none of the cost, because it kept the drum");
    assert.equal(p.grossProfitCents, 0, "the sale simply did not happen");
    assert.equal(p.returnedCents, 100000);
    assert.equal(p.returnedCostCents, 76000);
  });

  test("a drum written off costs the shop the goods, not just the margin", () => {
    soldAndReturned({ day: "2026-12-06", uuid: "profit-writeoff", restock: false });
    const p = profitSummary(dayRange("2026-12-06"));
    assert.equal(p.salesCents, 0, "the money went back");
    assert.equal(p.cogsCents, 76000, "but the drum is gone, so its cost stands");
    assert.equal(p.grossProfitCents, -76000, "the shop is out exactly what the drum cost it");
    assert.equal(p.returnedCostCents, 0, "nothing went back on the shelf");
  });

  test("half a sale coming back leaves half the margin", () => {
    soldAndReturned({
      day: "2026-12-07",
      uuid: "profit-half",
      restock: true,
      refundCents: 50000,
    });
    const p = profitSummary(dayRange("2026-12-07"));
    assert.equal(p.salesCents, 50000);
    assert.equal(p.cogsCents, 38000);
    assert.equal(p.grossProfitCents, 12000, "half of the 240 the whole drum earned");
  });

  test("the day-by-day column agrees with the total above it", () => {
    for (const d of ["2026-12-05", "2026-12-06", "2026-12-07"]) {
      const day = dailyProfit(dayRange(d)).find((r) => r.date === d);
      const total = profitSummary(dayRange(d));
      assert.ok(day, `${d} is still listed`);
      assert.equal(day.salesCents, total.salesCents, `${d} sales`);
      assert.equal(day.cogsCents, total.cogsCents, `${d} cost`);
      assert.equal(day.netProfitCents, total.netProfitCents, `${d} net`);
    }
  });
});

/**
 * The product table, when goods come back.
 *
 * The headline already nets returns out. If this table did not, the two
 * would disagree on any week with a return, and a report that disagrees
 * with itself is worse than no report.
 */
describe("the product table nets out what came back", () => {
  /** One drum of a named product sold, and some of it returned. */
  function soldAndBack(opts: {
    day: string;
    uuid: string;
    itemId: number;
    name: string;
    units: number;
    restock: boolean;
    returnUnits: number;
  }) {
    const saleId = sale({
      uuid: opts.uuid,
      atUtc: `${opts.day} 07:00:00`,
      itemId: opts.itemId,
      name: opts.name,
      units: opts.units,
      unitPriceCents: 100000,
      lineCostCents: 76000 * opts.units,
      cash: 100000 * opts.units,
    });
    const lineId = get<{ id: number }>(
      `SELECT id FROM sale_lines WHERE sale_id = ?`,
      saleId,
    )!.id;
    if (opts.returnUnits > 0) {
      const { lastInsertRowid: rid } = run(
        `INSERT INTO returns (sale_id, at, user_id, reason, refund_cents, credit_cents, method)
         VALUES (?, ?, 1, 'came back', ?, 0, 'cash')`,
        saleId,
        `${opts.day} 10:00:00`,
        100000 * opts.returnUnits,
      );
      run(
        `INSERT INTO return_lines (return_id, sale_line_id, item_id, units, qty_milli,
                                   refund_cents, cost_cents, restock, condition)
         VALUES (?, ?, ?, 1, ?, ?, ?, ?, '')`,
        rid,
        lineId,
        opts.itemId,
        // The sale put units × 1000 on the line; take back the same share.
        opts.returnUnits * 1000,
        100000 * opts.returnUnits,
        76000 * opts.returnUnits,
        opts.restock ? 1 : 0,
      );
    }
    return saleId;
  }

  test("a restocked return takes its revenue, cost and count off the product", () => {
    const DAY = "2026-12-12";
    soldAndBack({
      day: DAY, uuid: "pp-restock", itemId: 1, name: "Ungerol — 20 kg",
      units: 3, restock: true, returnUnits: 1,
    });
    const row = profitPerProduct(dayRange(DAY)).find((r) => r.item_id === 1);
    assert.ok(row, "the product is still listed");
    assert.equal(row.revenue_cents, 200000, "three sold, one back: two drums of revenue");
    assert.equal(row.cost_cents, 152000, "and two drums of cost");
    assert.equal(row.profit_cents, 48000);
    assert.equal(row.units, 2, "the count must drop too, or price per unit reads wrong");
  });

  test("a written-off return keeps the cost on the product that lost it", () => {
    const DAY = "2026-12-13";
    soldAndBack({
      day: DAY, uuid: "pp-writeoff", itemId: 1, name: "Ungerol — 20 kg",
      units: 3, restock: false, returnUnits: 1,
    });
    const row = profitPerProduct(dayRange(DAY)).find((r) => r.item_id === 1);
    assert.ok(row);
    assert.equal(row.revenue_cents, 200000, "the money for the third drum went back");
    assert.equal(row.cost_cents, 228000, "but all three drums left the shop");
    assert.equal(row.profit_cents, -28000, "two drums of margin, less one drum destroyed");
  });

  test("the product rows add up to the headline", () => {
    for (const d of ["2026-12-12", "2026-12-13"]) {
      const rows = profitPerProduct(dayRange(d), 200);
      const total = profitSummary(dayRange(d));
      const revenue = rows.reduce((n, r) => n + r.revenue_cents, 0);
      const cost = rows.reduce((n, r) => n + r.cost_cents, 0);
      assert.equal(revenue, total.salesCents, `${d} revenue`);
      assert.equal(cost, total.cogsCents, `${d} cost`);
    }
  });

  test("a drum returned long after it was sold shows as this period's loss", () => {
    // Sold on the 20th, brought back on the 27th. The 27th sold nothing.
    const saleId = sale({
      uuid: "pp-late",
      atUtc: "2026-12-20 07:00:00",
      itemId: 2,
      name: "1 L bottle",
      units: 1,
      unitPriceCents: 100000,
      lineCostCents: 76000,
      cash: 100000,
    });
    const lineId = get<{ id: number }>(`SELECT id FROM sale_lines WHERE sale_id = ?`, saleId)!.id;
    const { lastInsertRowid: rid } = run(
      `INSERT INTO returns (sale_id, at, user_id, reason, refund_cents, credit_cents, method)
       VALUES (?, '2026-12-27 10:00:00', 1, 'leaked', 100000, 0, 'cash')`,
      saleId,
    );
    run(
      `INSERT INTO return_lines (return_id, sale_line_id, item_id, units, qty_milli,
                                 refund_cents, cost_cents, restock, condition)
       VALUES (?, ?, 2, 1, 1000, 100000, 76000, 0, 'leaked')`,
      rid,
      lineId,
    );

    const rows = profitPerProduct(dayRange("2026-12-27"), 200);
    const row = rows.find((r) => r.item_id === 2);
    assert.ok(row, "the product must appear, though nothing was sold that day");
    assert.ok(row.name, "and it must be named, though no sale that day names it");
    assert.equal(row.revenue_cents, -100000, "money went out of the door");
    assert.equal(row.profit_cents, -100000, "written off, so the cost stays on the 20th");
  });
});
