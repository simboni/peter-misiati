/**
 * Integration tests for global search against a real SQLite database.
 *
 * The LIKE escaping in particular cannot be tested without a database: a bare
 * LIKE and a LIKE ... ESCAPE '\' behave identically on ordinary text and
 * differ only on names containing % or _, which is exactly the case that was
 * wrong before.
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/libsql";
import { createClient, type Client } from "@libsql/client";
import * as schema from "../src/server/db/schema";
import { globalSearch } from "../src/server/search";

type DB = ReturnType<typeof drizzle<typeof schema>>;

let dir = "";
let client: Client;
let db: DB;

const ORG = "org-1";
const OTHER = "org-2";
const NOW = new Date("2026-03-20T09:00:00Z");

const titles = (hits: { title: string }[]) => hits.map((h) => h.title).sort();

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "tallypay-search-"));
  client = createClient({ url: `file:${join(dir, "s.db")}` });
  db = drizzle(client, { schema });

  const migrations = join(process.cwd(), "drizzle");
  for (const f of (await readdir(migrations)).filter((x) => x.endsWith(".sql")).sort()) {
    const sql = await readFile(join(migrations, f), "utf8");
    for (const stmt of sql.split("--> statement-breakpoint")) {
      const t = stmt.trim();
      if (t) await client.execute(t);
    }
  }

  for (const id of [ORG, OTHER]) {
    await db.insert(schema.organization).values({ id, name: id, slug: id, createdAt: NOW });
  }

  await db.insert(schema.client).values([
    { id: "c1", organizationId: ORG, name: "Zippy Dry Cleaners", email: "zippy@example.test", phone: "0712345678" },
    { id: "c2", organizationId: ORG, name: "50% Off Traders" },
    { id: "c3", organizationId: ORG, name: "Under_score Co" },
    { id: "c9", organizationId: OTHER, name: "Rival Holdings", email: "rival@example.test" },
  ]);

  const inv = (id: string, number: string, total: number, org = ORG, cid = "c1", type = "invoice") => ({
    id,
    organizationId: org,
    clientId: cid,
    number,
    type,
    status: "sent",
    issueDate: NOW,
    dueDate: NOW,
    currency: "KES",
    subtotal: total,
    total,
    balanceDue: total,
    shareToken: `tok-${id}`,
  });

  await db.insert(schema.invoice).values([
    inv("i1", "INV-0042", 2_000_000),
    inv("i2", "INV-0043", 4_550_050),
    inv("i3", "QUO-0001", 999_999, ORG, "c1", "quotation"),
    inv("i9", "INV-9999", 2_000_000, OTHER, "c9"),
  ]);

  await db.insert(schema.item).values([
    { id: "it1", organizationId: ORG, name: "Dry cleaning service", description: "Per garment, express", unitPrice: 50_000 },
    { id: "it2", organizationId: ORG, name: "Retired service", unitPrice: 100, active: false },
  ]);

  // What an invoice was actually FOR — people remember the job, not INV-0042.
  await db.insert(schema.invoiceLine).values([
    { id: "l1", invoiceId: "i1", title: "Curtain cleaning", description: "Three sets, heavy", quantityMilli: 1000, unitPrice: 2_000_000, taxRateBps: 0, lineSubtotal: 2_000_000, taxAmount: 0, lineTotal: 2_000_000, sortOrder: 0 },
  ]);

  await db.insert(schema.payment).values([
    { id: "p1", organizationId: ORG, invoiceId: "i1", clientId: "c1", number: "RCP-0001", amount: 500_000, method: "mpesa", reference: "SHJ4X2YZ01", paidAt: NOW, kind: "partial", shareToken: "rcp-tok-1" },
    { id: "p9", organizationId: OTHER, invoiceId: "i9", clientId: "c9", number: "RCP-9999", amount: 500_000, method: "mpesa", reference: "RIVALCODE9", paidAt: NOW, kind: "partial", shareToken: "rcp-tok-9" },
  ]);

  await db.insert(schema.expense).values([
    { id: "e1", organizationId: ORG, expenseDate: NOW, category: "Transport", payee: "Mwangi Logistics", description: "Van hire for deliveries", amount: 1_500_000, reference: "BANK-77" },
  ]);

  await db.insert(schema.creditNote).values([
    { id: "cn1", organizationId: ORG, clientId: "c1", number: "CN-0001", issueDate: NOW, currency: "KES", reason: "Damaged linen", total: 300_000, shareToken: "cn-tok-1" },
  ]);

  await db.insert(schema.deliveryNote).values([
    { id: "dn1", organizationId: ORG, clientId: "c1", number: "DN-0001", deliveryDate: NOW, status: "delivered", receivedBy: "Mary Wanjiru", shareToken: "dn-tok-1" },
  ]);

  await db.insert(schema.recurringInvoice).values([
    { id: "r1", organizationId: ORG, clientId: "c1", title: "Monthly linen retainer", frequency: "monthly", interval: 1, startDate: NOW, nextRunDate: NOW, status: "active" },
  ]);
});

after(async () => {
  client?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

test("finds an invoice by number, whatever the case", async () => {
  assert.deepEqual(titles(await globalSearch(db, ORG, "INV-0042")), ["INV-0042"]);
  assert.deepEqual(titles(await globalSearch(db, ORG, "inv-0042")), ["INV-0042"]);
});

test("finds an invoice by the amount a person would type", async () => {
  assert.deepEqual(titles(await globalSearch(db, ORG, "20000")), ["INV-0042"]);
  assert.deepEqual(titles(await globalSearch(db, ORG, "20,000")), ["INV-0042"], "commas are ignored");
  assert.deepEqual(titles(await globalSearch(db, ORG, "45500.50")), ["INV-0043"], "decimals work");
});

test("a client's name finds the client and every document of theirs", async () => {
  // Widened deliberately: this used to assert invoices and the client only,
  // which was the whole complaint — receipts, credit notes, delivery notes
  // and schedules were invisible to search.
  const hits = await globalSearch(db, ORG, "Zippy");
  assert.deepEqual(titles(hits), [
    "CN-0001",
    "DN-0001",
    "INV-0042",
    "INV-0043",
    "Monthly linen retainer",
    "QUO-0001",
    "RCP-0001",
    "Zippy Dry Cleaners",
  ]);
});

test("clients are searchable by email and phone", async () => {
  assert.deepEqual(titles(await globalSearch(db, ORG, "zippy@example")), ["Zippy Dry Cleaners"]);
  assert.deepEqual(titles(await globalSearch(db, ORG, "071234")), ["Zippy Dry Cleaners"]);
});

// The regression this file exists for.
test("LIKE wildcards in the DATA are findable", async () => {
  assert.deepEqual(titles(await globalSearch(db, ORG, "50%")), ["50% Off Traders"]);
  assert.deepEqual(titles(await globalSearch(db, ORG, "50% Off")), ["50% Off Traders"]);
  assert.deepEqual(titles(await globalSearch(db, ORG, "Under_score")), ["Under_score Co"]);
});

test("LIKE wildcards in the QUERY are not treated as wildcards", async () => {
  // Were these unescaped, "%%" would match every row in every table.
  assert.deepEqual(await globalSearch(db, ORG, "%%"), []);
  assert.deepEqual(await globalSearch(db, ORG, "___"), []);
  assert.deepEqual(await globalSearch(db, ORG, "%Zippy%"), [], "literal, so no match");
});

test("search never crosses the tenant boundary", async () => {
  // Same amount exists in both orgs; only ours may come back.
  assert.deepEqual(titles(await globalSearch(db, ORG, "20000")), ["INV-0042"]);
  assert.deepEqual(titles(await globalSearch(db, OTHER, "20000")), ["INV-9999"]);
  assert.deepEqual(await globalSearch(db, ORG, "Rival"), [], "another tenant's client is invisible");
  assert.deepEqual(await globalSearch(db, ORG, "INV-9999"), []);
});

test("inactive items are left out", async () => {
  assert.deepEqual(titles(await globalSearch(db, ORG, "Retired")), []);
  assert.deepEqual(titles(await globalSearch(db, ORG, "Dry cleaning")), ["Dry cleaning service"]);
});

test("quotations are labelled as quotations, not invoices", async () => {
  const hits = await globalSearch(db, ORG, "QUO-0001");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].kind, "quotation");
  assert.equal(hits[0].href, "/quotations/i3");
});

test("a one-character query does no work", async () => {
  assert.deepEqual(await globalSearch(db, ORG, "I"), []);
  assert.deepEqual(await globalSearch(db, ORG, " "), []);
  assert.deepEqual(await globalSearch(db, ORG, ""), []);
});

// --- every record type is reachable -----------------------------------------

const kinds = (hits: { kind: string }[]) => hits.map((h) => h.kind).sort();

test("a receipt is findable by its number", async () => {
  assert.deepEqual(titles(await globalSearch(db, ORG, "RCP-0001")), ["RCP-0001"]);
});

test("a payment is findable by its M-Pesa code", async () => {
  // The code is what a client sends you; it has to be searchable.
  const hits = await globalSearch(db, ORG, "SHJ4X2YZ01");
  assert.deepEqual(titles(hits), ["RCP-0001"]);
  assert.equal(hits[0].kind, "receipt");
  assert.equal(hits[0].href, "/d/rcp-tok-1");
});

test("an expense is findable by description, payee and category", async () => {
  assert.deepEqual(titles(await globalSearch(db, ORG, "Van hire")), ["Van hire for deliveries"]);
  assert.deepEqual(titles(await globalSearch(db, ORG, "Mwangi")), ["Van hire for deliveries"]);
  assert.deepEqual(titles(await globalSearch(db, ORG, "Transport")), ["Van hire for deliveries"]);
});

test("a credit note is findable by number and by reason", async () => {
  assert.deepEqual(titles(await globalSearch(db, ORG, "CN-0001")), ["CN-0001"]);
  assert.deepEqual(titles(await globalSearch(db, ORG, "Damaged linen")), ["CN-0001"]);
});

test("a delivery note is findable by number and by who signed for it", async () => {
  assert.deepEqual(titles(await globalSearch(db, ORG, "DN-0001")), ["DN-0001"]);
  assert.deepEqual(titles(await globalSearch(db, ORG, "Wanjiru")), ["DN-0001"]);
});

test("a recurring schedule is findable by its title", async () => {
  const hits = await globalSearch(db, ORG, "linen retainer");
  assert.deepEqual(titles(hits), ["Monthly linen retainer"]);
  assert.equal(hits[0].kind, "recurring");
});

test("an invoice is findable by what was billed, not just its number", async () => {
  const hits = await globalSearch(db, ORG, "Curtain cleaning");
  assert.deepEqual(titles(hits), ["INV-0042"], "the line text should find its invoice");
});

test("one client's name reaches everything of theirs", async () => {
  // The real test of "global": one query, every kind of record.
  const found = new Set(kinds(await globalSearch(db, ORG, "Zippy")));
  for (const k of ["invoice", "quotation", "client", "receipt", "credit-note", "delivery-note", "recurring"]) {
    assert.ok(found.has(k), `searching a client name should surface their ${k} (got ${[...found].join(", ")})`);
  }
});

test("no new record type leaks across the tenant boundary", async () => {
  assert.deepEqual(await globalSearch(db, ORG, "RIVALCODE9"), [], "another org's M-Pesa code");
  assert.deepEqual(await globalSearch(db, ORG, "RCP-9999"), [], "another org's receipt");
});

test("an item is findable by its price", async () => {
  // 50_000 minor units = KES 500.00, which is what someone would type.
  assert.deepEqual(titles(await globalSearch(db, ORG, "500")), ["Dry cleaning service"]);
});
