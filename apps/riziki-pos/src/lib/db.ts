/**
 * Database access. Node's built-in SQLite — no external service to configure,
 * so the shop's data lives in one file that can be copied, backed up or emailed.
 *
 * Everything that changes stock goes through `postMovement` or a transaction
 * that calls it, so the ledger can never be bypassed.
 */

import { DatabaseSync } from "node:sqlite";
import { readFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
// `units.ts` imports nothing, so this cannot become a cycle.
import { MILLI } from "./units.ts";

export type Role = "owner" | "staff";

export interface User {
  id: number;
  name: string;
  role: Role;
  active: number;
  /** Extra permissions granted to this person by name. See `can()` in auth.ts. */
  permissions?: string;
}

/**
 * What an item's price columns mean. See the `items` table in schema.sql —
 * 'unit' is a price per kilogram or litre and the customer names the quantity;
 * 'pack' is a price for one whole thing.
 */
export type PriceBasis = "pack" | "unit";

export interface Item {
  id: number;
  chemical_id: number | null;
  name: string;
  kind: "bulk" | "pack" | "finished" | "packaging";
  canonical_unit: "kg" | "L" | "pcs";
  size_milli: number;
  unit_label: string;
  sellable: number;
  price_basis: PriceBasis;
  /** What the shop asks for one unit. The only price an item has. */
  price_cents: number;
  /** The least it may go for without the owner. Zero means no floor set. */
  floor_cents: number;
  /** The most it may go for without the owner. Zero means no ceiling set. */
  ceiling_cents: number;
  cost_cents: number;
  reorder_level_milli: number;
  active: number;
}

export interface StockRow extends Item {
  qty_milli: number;
}

export type MovementReason =
  | "opening"
  | "purchase"
  | "sale"
  | "sale_void"
  | "repack_out"
  | "repack_in"
  | "repack_loss"
  | "batch_consume"
  | "batch_output"
  | "adjustment"
  | "stocktake";

const DB_PATH = process.env.RIZIKI_DB ?? join(process.cwd(), "data", "riziki.db");

let _db: DatabaseSync | null = null;

export function db(): DatabaseSync {
  if (_db) return _db;

  mkdirSync(dirname(DB_PATH), { recursive: true });

  const conn = new DatabaseSync(DB_PATH);
  conn.exec("PRAGMA journal_mode = WAL");
  conn.exec("PRAGMA foreign_keys = ON");
  /*
    NO busy_timeout, AND THAT IS DELIBERATE. IT WAS TRIED AND REVERTED.

    It was set to five seconds so that a second writer would wait its turn
    rather than be refused outright — at the counter, SQLITE_BUSY is not a
    slow sale, it is a refused one. That reasoning is sound and the remedy
    was wrong, because of what this driver is.

    node:sqlite is SYNCHRONOUS and this server has one thread. SQLite's busy
    handler does not yield: it sleeps in C and retries. So a busy_timeout is
    not "this query waits" — it is "the entire process stops answering",
    every screen, every device, for as long as the timeout allows. One
    contended write would freeze the shop for five seconds.

    Refusing instantly is bad in a way somebody sees and retries. Freezing
    everything is bad in a way that looks like the system hanging, which is
    exactly what was reported. Zero is what the shop traded on for months.

    The real fix for a refused sale is to stop two writes colliding, or to
    retry one in the application where the loop can keep turning — not to
    hold the only thread the shop has.
  */

  const schema = readFileSync(join(process.cwd(), "src", "lib", "schema.sql"), "utf8");
  conn.exec(schema);
  migrate(conn);

  _db = conn;
  return conn;
}

/**
 * Schema changes applied to a file that already exists.
 *
 * `CREATE TABLE IF NOT EXISTS` builds a new database correctly and does exactly
 * nothing to an old one, so a column added to schema.sql would be present on a
 * developer's fresh copy and missing on the till — the worst possible split,
 * because everything would work here and fail there. Every entry below is
 * therefore stated twice: in schema.sql for a new file, and here for the file
 * the shop has been trading on since March.
 *
 * Only shape may be changed here — a column added, renamed or dropped. Anything
 * that rewrites the VALUES in existing rows belongs behind a button the owner
 * presses, not in a code path that opens the database: see `adoptUnitPricing`.
 * Each step checks the current shape first, so opening the file twice is the
 * same as opening it once.
 */
const RENAMED_COLUMNS: Array<{ table: string; from: string; to: string }> = [
  // One price, not a retail one and a wholesale one. See the `items` comment in
  // schema.sql for why the tier switch was the wrong instrument.
  { table: "items", from: "retail_cents", to: "price_cents" },
  { table: "price_changes", from: "old_retail", to: "old_price" },
  { table: "price_changes", from: "new_retail", to: "new_price" },
];

/**
 * Dropped once nothing reads them.
 *
 * `wholesale_cents` held the second of two prices for one thing. Its value is
 * not recoverable afterwards, which is the right trade: leaving a column nobody
 * reads is how the next person concludes there are still two prices.
 */
const DROPPED_COLUMNS: Array<{ table: string; column: string }> = [
  { table: "items", column: "wholesale_cents" },
  { table: "price_changes", column: "old_wholesale" },
  { table: "price_changes", column: "new_wholesale" },
];

/**
 * Tables from features that shipped and were taken out again.
 *
 * `conversions` held the ratio behind a screen for diluting a concentrate into
 * another product. The shop tried that workflow, did not want it, and both
 * dilutions are one-ingredient recipes now — but a database that ran the version
 * in between still has the table, with rows pointing at items by foreign key.
 * That is not merely untidy: it silently refused to let those products be
 * deleted, offering the button and then failing with "that did not work".
 *
 * Dropped rather than left, because a table nobody reads is one the next person
 * has to work out the meaning of, and this one bites while they do.
 */
const RETIRED_TABLES = ["conversions"];

const ADDED_COLUMNS: Array<{ table: string; column: string; definition: string }> = [
  /*
    Undoing a delivery that should not be there at all.

    Stated here as well as in schema.sql, because `CREATE TABLE IF NOT EXISTS`
    does nothing to a database that already has the table — and the shop's does.
  */
  { table: "purchases", column: "client_uuid", definition: "TEXT" },
  { table: "purchases", column: "void_reason", definition: "TEXT" },
  { table: "purchases", column: "voided_by", definition: "INTEGER REFERENCES users(id)" },
  { table: "purchases", column: "voided_at", definition: "TEXT" },
  {
    table: "items",
    column: "price_basis",
    definition: "TEXT NOT NULL DEFAULT 'pack' CHECK (price_basis IN ('pack', 'unit'))",
  },
  /*
    Is this thing poured into containers before anybody asks for it?

    Off for everything, and that is the whole safety of it. Ungerol is sold by
    the 5, 10 and 20 kg and none of those is ever pre-filled — it is weighed out
    of the drum when somebody asks. A counter that checked filled containers for
    Ungerol would refuse a sale the shop makes daily. So the count is only kept,
    and only enforced, for the things the owner says are actually poured.
  */
  { table: "items", column: "packed", definition: "INTEGER NOT NULL DEFAULT 0 CHECK (packed IN (0, 1))" },
  /*
    How far past zero this may be sold, in thousandths.

    Zero for everything, which is the behaviour the shop has always had: the
    till refuses what the shelf cannot cover. A number here says the shop can
    fetch that much from the yard next door and put it back on the next
    delivery — and the stock going negative is exactly the record of what is
    owed, which a delivery then absorbs on its own.
  */
  { table: "items", column: "oversell_milli", definition: "INTEGER NOT NULL DEFAULT 0 CHECK (oversell_milli >= 0)" },
  /*
    When a batch was undone, if it was.

    A mix is not deleted — it happened, somebody recorded it, and the ledger
    entries it wrote are append-only. It is marked, reversed by opposite
    entries, and skipped when a cost price is worked out again from history.
  */
  /*
    A recipe the counter is not to offer.

    Off for everything, which is how the shop has always worked. On, and the
    recipe stays exactly where it is — the owner's book, the mixing board, the
    version history — but the sell screen stops listing it, so a mix that is
    made to order for one customer, or one the owner would rather nobody tapped
    by accident, is not a thing an attendant can reach.
  */
  /*
    What ONE person may see and do, beyond what their role gives them.

    Empty for everybody, which is exactly the two-role system the shop has
    always had: an owner sees everything, an attendant sells. A shop that wants
    a manager — somebody who records deliveries and counts stock but never sees
    a cost price — names the handful of things that person may do, here, one
    comma-separated key per permission. Owners are not affected: an owner passes
    every check by being an owner, and there is no way to take anything away
    from one. That is deliberate: the account that can grant permissions must
    not be the account somebody can quietly cripple.
  */
  { table: "users", column: "permissions", definition: "TEXT NOT NULL DEFAULT ''" },
  { table: "formulas", column: "hidden", definition: "INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1))" },
  { table: "batches", column: "voided_at", definition: "TEXT" },
  { table: "sale_lines", column: "rate_cents", definition: "INTEGER NOT NULL DEFAULT 0 CHECK (rate_cents >= 0)" },
  {
    table: "sale_lines",
    column: "list_price_cents",
    definition: "INTEGER NOT NULL DEFAULT 0 CHECK (list_price_cents >= 0)",
  },
  {
    table: "quote_lines",
    column: "list_price_cents",
    definition: "INTEGER NOT NULL DEFAULT 0 CHECK (list_price_cents >= 0)",
  },
  { table: "quote_lines", column: "qty_milli", definition: "INTEGER NOT NULL DEFAULT 0 CHECK (qty_milli >= 0)" },
  { table: "quote_lines", column: "rate_cents", definition: "INTEGER NOT NULL DEFAULT 0 CHECK (rate_cents >= 0)" },
  {
    table: "items",
    column: "ceiling_cents",
    definition: "INTEGER NOT NULL DEFAULT 0 CHECK (ceiling_cents >= 0)",
  },
  /*
    Which bundle a line was sold or quoted as.

    The `bundles` table itself needs no entry here — `CREATE TABLE IF NOT
    EXISTS` in schema.sql runs on every open and builds it on the shop's file
    as readily as on a fresh one. Columns added to a table that already exists
    are the only thing that needs saying twice.

    No REFERENCES clause: SQLite cannot add a column with a foreign key to a
    table that already has rows, and the constraint would buy nothing here —
    nothing deletes a bundle, it is only ever switched off.
  */
  { table: "sale_lines", column: "bundle_id", definition: "INTEGER" },
  // What one drum on that delivery held — see the note in schema.sql.
  { table: "purchase_lines", column: "size_milli", definition: "INTEGER NOT NULL DEFAULT 0" },
  // What a recipe's batch is measured in — see the note in schema.sql.
  { table: "formula_versions", column: "ref_unit", definition: "TEXT NOT NULL DEFAULT 'L'" },
  { table: "quote_lines", column: "bundle_id", definition: "INTEGER" },
  /*
    Mixing a recipe in advance instead of billing it at the counter.

    `formulas.output_item_id` is the switch between the two, and the batch
    columns record what a run put on the shelf and which row each ingredient
    came off. The `batches` and `batch_lines` tables themselves need no entry —
    schema.sql has carried them all along; only the new columns need saying
    twice.
  */
  { table: "formulas", column: "output_item_id", definition: "INTEGER" },
  { table: "batches", column: "output_item_id", definition: "INTEGER" },
  { table: "batch_lines", column: "item_id", definition: "INTEGER" },
];

/**
 * Indexes on columns that ADDED_COLUMNS creates.
 *
 * These cannot live in schema.sql, and the reason cost the shop an outage.
 * schema.sql is exec'd IN FULL on every open, before this function runs. On a
 * new file that is fine — the CREATE TABLE above the index carries the column.
 * On the file the shop has been trading on, the table already exists without
 * it, `CREATE TABLE IF NOT EXISTS` does nothing, and the CREATE INDEX below it
 * is then asked to index a column that will not exist for another few
 * milliseconds. SQLite refuses, the whole exec throws, and every screen in the
 * app answers 500 — while a developer's fresh copy works perfectly.
 *
 * So: if a new column is worth an index, the index belongs here, after the
 * ALTER TABLE that makes the column real.
 */
const ADDED_INDEXES = [
  { name: "idx_formulas_output", sql: "CREATE INDEX IF NOT EXISTS idx_formulas_output ON formulas(output_item_id)", table: "formulas", column: "output_item_id" },
  { name: "idx_batches_output", sql: "CREATE INDEX IF NOT EXISTS idx_batches_output ON batches(output_item_id)", table: "batches", column: "output_item_id" },
  { name: "idx_batch_lines_item", sql: "CREATE INDEX IF NOT EXISTS idx_batch_lines_item ON batch_lines(item_id)", table: "batch_lines", column: "item_id" },
  /*
    The replay guard on a delivery, for a shop that has been trading.

    A fresh file gets UNIQUE from the column declaration in schema.sql. SQLite
    cannot add a UNIQUE column by ALTER TABLE, so on the live file the same
    promise has to be made by an index — and it has to be made, not merely
    checked in code: two taps a second apart are two requests, and only the
    database can decide which of them is first.
  */
  { name: "idx_purchases_client_uuid", sql: "CREATE UNIQUE INDEX IF NOT EXISTS idx_purchases_client_uuid ON purchases(client_uuid)", table: "purchases", column: "client_uuid" },
];

function migrate(conn: DatabaseSync): void {
  const columnsOf = (table: string) =>
    (conn.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);

  // Renames first: a column added below may be the one a rename is producing,
  // and adding it empty before the rename would leave the values behind.
  for (const { table, from, to } of RENAMED_COLUMNS) {
    const columns = columnsOf(table);
    if (!columns.length) continue; // table not created yet — schema.sql owns it
    if (!columns.includes(from) || columns.includes(to)) continue;
    conn.exec(`ALTER TABLE ${table} RENAME COLUMN ${from} TO ${to}`);
  }

  for (const { table, column, definition } of ADDED_COLUMNS) {
    const columns = columnsOf(table);
    if (!columns.length) continue;
    if (columns.includes(column)) continue;
    conn.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  /*
    Indexes on the columns just added.

    After the loop above, never before it, and each one still checks that its
    column actually arrived — a table this migration has not created yet is
    schema.sql's to build on the next open.
  */
  for (const { sql, table, column } of ADDED_INDEXES) {
    const columns = columnsOf(table);
    if (!columns.length) continue;
    if (!columns.includes(column)) continue;
    conn.exec(sql);
  }

  for (const { table, column } of DROPPED_COLUMNS) {
    const columns = columnsOf(table);
    if (!columns.length) continue;
    if (!columns.includes(column)) continue;
    conn.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  }

  // Last, so a table being dropped cannot be one the steps above still need.
  for (const table of RETIRED_TABLES) {
    if (columnsOf(table).length) conn.exec(`DROP TABLE ${table}`);
  }
}

/** Reset the module-level handle — used by tests that swap the database file. */
export function closeDb(): void {
  if (_db) {
    _db.close();
    _db = null;
  }
}

// --------------------------------------------------------------- primitives

/**
 * node:sqlite hands back rows with a null prototype. React refuses to serialise
 * those from a Server Component to a Client Component ("Classes or null
 * prototypes are not supported"), so every row is copied into a plain object
 * here — once, centrally — rather than leaving each screen to remember.
 */
function plain<T>(row: unknown): T {
  return Object.assign({}, row) as T;
}

export function all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] {
  const rows = db()
    .prepare(sql)
    .all(...(params as never[]));
  return rows.map((r) => plain<T>(r));
}

export function get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T | undefined {
  const row = db()
    .prepare(sql)
    .get(...(params as never[]));
  return row === undefined ? undefined : plain<T>(row);
}

export function run(sql: string, ...params: unknown[]): { lastInsertRowid: number; changes: number } {
  const r = db()
    .prepare(sql)
    .run(...(params as never[]));
  return { lastInsertRowid: Number(r.lastInsertRowid), changes: Number(r.changes) };
}

/**
 * Run `fn` inside a transaction. Any throw rolls the whole thing back — which is
 * what keeps a half-recorded sale (money taken, stock not moved) from existing.
 */
export function tx<T>(fn: () => T): T {
  const conn = db();
  conn.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    conn.exec("COMMIT");
    return result;
  } catch (err) {
    conn.exec("ROLLBACK");
    throw err;
  }
}

// ------------------------------------------------------------- stock ledger

export interface MovementInput {
  itemId: number;
  deltaMilli: number;
  reason: MovementReason;
  refType?: string | null;
  refId?: number | null;
  userId?: number | null;
  note?: string | null;
}

/**
 * The only supported way to change stock. Writing to `stock_movements` directly
 * elsewhere is fine, but going through here keeps the audit fields consistent.
 */
export function postMovement(m: MovementInput): number {
  if (m.deltaMilli === 0) throw new Error("a stock movement of zero is not a movement");
  const { lastInsertRowid } = run(
    `INSERT INTO stock_movements (item_id, delta_milli, reason, ref_type, ref_id, user_id, note)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    m.itemId,
    m.deltaMilli,
    m.reason,
    m.refType ?? null,
    m.refId ?? null,
    m.userId ?? null,
    m.note ?? null,
  );
  return lastInsertRowid;
}

export function stockOf(itemId: number): number {
  const row = get<{ qty: number }>(
    `SELECT COALESCE(SUM(delta_milli), 0) AS qty FROM stock_movements WHERE item_id = ?`,
    itemId,
  );
  return row?.qty ?? 0;
}

/** Total stock of a substance across every pack size, in its canonical unit. */
export function chemicalStock(chemicalId: number): number {
  const row = get<{ qty: number }>(
    `SELECT COALESCE(SUM(m.delta_milli), 0) AS qty
       FROM stock_movements m
       JOIN items i ON i.id = m.item_id
      WHERE i.chemical_id = ?`,
    chemicalId,
  );
  return row?.qty ?? 0;
}

export function stockRows(kinds?: string[]): StockRow[] {
  if (kinds && kinds.length) {
    const marks = kinds.map(() => "?").join(",");
    return all<StockRow>(
      `SELECT i.*, COALESCE(SUM(m.delta_milli), 0) AS qty_milli
         FROM items i
         LEFT JOIN stock_movements m ON m.item_id = i.id
        WHERE i.active = 1 AND i.kind IN (${marks})
        GROUP BY i.id
        ORDER BY i.kind, i.name`,
      ...kinds,
    );
  }
  return all<StockRow>(
    `SELECT i.*, COALESCE(SUM(m.delta_milli), 0) AS qty_milli
       FROM items i
       LEFT JOIN stock_movements m ON m.item_id = i.id
      WHERE i.active = 1
      GROUP BY i.id
      ORDER BY i.kind, i.name`,
  );
}

// ------------------------------------------------------------------- audit

export function audit(
  userId: number | null,
  action: string,
  entity: string,
  entityId?: number | null,
  detail?: string,
): void {
  run(
    `INSERT INTO audit_log (user_id, action, entity, entity_id, detail)
     VALUES (?, ?, ?, ?, ?)`,
    userId,
    action,
    entity,
    entityId ?? null,
    detail ?? null,
  );
}

// ------------------------------------------------------------------ costing

/**
 * Weighted-average cost per kilogram, litre or piece, recalculated on every
 * delivery.
 *
 * Chosen over FIFO layers deliberately: with imported chemicals repricing every
 * few weeks, an always-current average keeps selling prices honest, and it is one
 * column rather than a layer table.
 *
 * Per UNIT OF MEASURE, not per container, and that distinction is the whole of
 * this function. It used to average the cost of a drum and divide by the item's
 * one container size wherever a cost per kilogram was wanted. That works only
 * while every drum is the same size, and Ufacid arrives in 250 kg drums and in
 * 200 kg drums: averaging "cost of a drum" across two different drums produces
 * a number that is the cost of nothing, and every margin computed from it is
 * wrong. A kilogram is a kilogram whatever it came in.
 */
export function updateAverageCost(
  itemId: number,
  incomingMilli: number,
  incomingCostCents: number,
): void {
  const item = get<Item>(`SELECT * FROM items WHERE id = ?`, itemId);
  if (!item) throw new Error(`unknown item ${itemId}`);

  // Stock read BEFORE the arriving quantity is posted — see the note at the top
  // of `purchasing.ts`. Counting it on both sides would halve the new average.
  const onHandMilli = Math.max(0, stockOf(itemId));

  const existingValue = Math.round((onHandMilli * item.cost_cents) / MILLI);
  const totalMilli = onHandMilli + incomingMilli;
  const newCost =
    totalMilli > 0
      ? Math.round(((existingValue + incomingCostCents) * MILLI) / totalMilli)
      : item.cost_cents;

  run(`UPDATE items SET cost_cents = ? WHERE id = ?`, newCost, itemId);
}
