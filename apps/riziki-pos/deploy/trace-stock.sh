#!/bin/sh
# Why does the shelf disagree with the system for one product?
#
#   sh deploy/trace-stock.sh ufacid
#   sh deploy/trace-stock.sh "caustic"        # part of the name is enough
#
# Reported as: "Ufacid, 20 on the shelf and 9 in the system." The system's
# figure is never typed in — it is the sum of every movement ever recorded
# against that product — so a disagreement is always one of a short list of
# things, and this prints every one of them for the product you name.
#
# Read-only. Safe while the shop is selling.

set -u
COMPOSE_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$COMPOSE_DIR"

NEEDLE="${1:-}"
if [ -z "$NEEDLE" ]; then
  echo "Which product? e.g.  sh deploy/trace-stock.sh ufacid"
  exit 2
fi

docker compose exec -T -e NEEDLE="$NEEDLE" pos node -e '
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.env.RIZIKI_DB || "/app/data/riziki.db", { readOnly: true });
const needle = `%${process.env.NEEDLE}%`;
const q = (sql, ...a) => db.prepare(sql).all(...a);
const one = (sql, ...a) => db.prepare(sql).get(...a);

const U = (milli, unit) => `${(milli / 1000).toFixed(3).replace(/\.?0+$/, "")} ${unit}`;
const head = (s) => { console.log(`\n${s}`); console.log("-".repeat(60)); };

const items = q(
  `SELECT i.id, i.name, i.canonical_unit AS unit, i.active, i.sellable, i.kind,
          i.size_milli, i.unit_label, c.name AS chemical
     FROM items i LEFT JOIN chemicals c ON c.id = i.chemical_id
    WHERE i.name LIKE ? OR c.name LIKE ?
    ORDER BY i.active DESC, i.id`,
  needle, needle,
);

if (!items.length) { console.log(`Nothing matches "${process.env.NEEDLE}".`); process.exit(0); }

head(`1. EVERY PRODUCT MATCHING "${process.env.NEEDLE}"`);
if (items.length > 1) {
  console.log("  !! More than one. This is the commonest cause of a shelf that");
  console.log("     disagrees: deliveries booked against one and sales rung up");
  console.log("     against the other. The shelf holds the total; the system");
  console.log("     splits it. Check the two figures below add up to what is there.");
  console.log("");
}
for (const it of items) {
  const held = one(`SELECT COALESCE(SUM(delta_milli),0) AS v FROM stock_movements WHERE item_id = ?`, it.id).v;
  console.log(`  #${it.id}  ${it.name}${it.active ? "" : "  (RETIRED)"}${it.sellable ? "" : "  (not sold)"}`);
  console.log(`        chemical: ${it.chemical ?? "—"}   kind: ${it.kind}   container: ${it.unit_label} of ${U(it.size_milli, it.unit)}`);
  console.log(`        SYSTEM SAYS: ${U(held, it.unit)}`);
}

for (const it of items) {
  head(`2. HOW #${it.id} ${it.name} GOT TO ITS FIGURE`);
  const byReason = q(
    `SELECT reason, COUNT(*) AS n, COALESCE(SUM(delta_milli),0) AS v
       FROM stock_movements WHERE item_id = ? GROUP BY reason ORDER BY ABS(SUM(delta_milli)) DESC`,
    it.id,
  );
  let net = 0;
  for (const r of byReason) {
    net += r.v;
    const sign = r.v >= 0 ? "+" : "−";
    console.log(`  ${r.reason.padEnd(15)}${String(r.n).padStart(5)} time(s)  ${sign}${U(Math.abs(r.v), it.unit).padStart(12)}`);
  }
  console.log(`  ${" ".repeat(33)}${"-".repeat(13)}`);
  console.log(`  ${"WHAT IS LEFT".padEnd(33)}${U(net, it.unit).padStart(13)}`);
  if (net < 0) console.log("  !! NEGATIVE. More has been sold than was ever booked in.");

  head(`3. THE LAST 25 MOVEMENTS OF #${it.id}, NEWEST FIRST`);
  const moves = q(
    `SELECT m.id, m.at, m.delta_milli AS d, m.reason, m.ref_type, m.ref_id, u.name AS who, m.note
       FROM stock_movements m LEFT JOIN users u ON u.id = m.user_id
      WHERE m.item_id = ? ORDER BY m.id DESC LIMIT 25`,
    it.id,
  );
  const total = one(`SELECT COALESCE(SUM(delta_milli),0) AS v FROM stock_movements WHERE item_id = ?`, it.id).v;
  let running = total;
  for (const m of moves) {
    const when = String(m.at).slice(0, 16);
    const sign = m.d >= 0 ? "+" : "−";
    console.log(
      `  ${when}  ${sign}${U(Math.abs(m.d), it.unit).padStart(11)}  ${String(m.reason).padEnd(14)}` +
      `  after ${U(running, it.unit).padStart(11)}  ${m.ref_type ? m.ref_type + "#" + m.ref_id : ""} ${m.who ?? ""}${m.note ? " · " + m.note : ""}`,
    );
    running -= m.d;
  }
  if (!moves.length) console.log("  (nothing has ever been recorded against this product)");

  head(`3b. EVERY SALE OF #${it.id} IN THE LAST 7 DAYS, AGAINST WHAT MOVED`);
  /*
    "Two were sold, only one came off the stock."

    Several units of the same thing on ONE receipt come off as ONE movement:
    two 23 kg jerricans is a single row reading 46 kg, noted "2 x jerrican",
    not two rows. Counting rows therefore undercounts, and that is the first
    thing to rule out. A sale that was voided is the second: it is still in
    the sales list, marked Voided, and its stock has been handed back.

    So this lays them side by side. WANTED is what the sale says left the
    shop; MOVED is what the ledger actually took off. They must agree, and
    the line says so in plain words rather than leaving it to arithmetic.
  */
  // Every string is bound, not written inline: SQLite reads a double-quoted
  // word as a COLUMN name, and this whole script lives inside single quotes
  // in the shell, so there are no single quotes available to spend on SQL.
  const sales = q(
    `SELECT s.id AS sale, s.at, s.status, sl.units, sl.qty_milli AS want,
            COALESCE((SELECT SUM(-m.delta_milli) FROM stock_movements m
                       WHERE m.ref_type = ? AND m.ref_id = s.id
                         AND m.item_id = sl.item_id AND m.reason = ?), 0) AS moved,
            COALESCE((SELECT SUM(m.delta_milli) FROM stock_movements m
                       WHERE m.ref_type = ? AND m.ref_id = s.id
                         AND m.item_id = sl.item_id AND m.reason = ?), 0) AS back
       FROM sale_lines sl JOIN sales s ON s.id = sl.sale_id
      WHERE sl.item_id = ?
        AND date(s.at, ?) >= date(?, ?, ?)
      ORDER BY s.at DESC LIMIT 40`,
    "sale", "sale", "sale", "sale_void", it.id, "+3 hours", "now", "+3 hours", "-7 days",
  );
  if (!sales.length) console.log("  (nothing sold in the last seven days)");
  let mismatch = 0;
  for (const r of sales) {
    const ok = r.moved === r.want;
    if (!ok) mismatch++;
    const voided = r.status === "voided";
    console.log(
      `  ${String(r.at).slice(0, 16)}  sale#${String(r.sale).padEnd(6)} ` +
      `sold ${String(r.units).padStart(3)} ×   wanted ${U(r.want, it.unit).padStart(10)}  ` +
      `moved ${U(r.moved, it.unit).padStart(10)}  ${ok ? "ok" : "!! DOES NOT AGREE"}` +
      `${voided ? "   VOIDED, " + U(r.back, it.unit) + " handed back" : ""}`,
    );
  }
  if (sales.length && !mismatch) {
    console.log("");
    console.log("  Every sale moved exactly what it said it did. If the count still");
    console.log("  looks short, it is ROWS being counted rather than quantity: look");
    console.log("  at the 'x' column above — two on one receipt is one row.");
  }

  head(`4. WHAT IS IN CONTAINERS, FOR #${it.id}`);
  // Packing is a BREAKDOWN of the same quantity, never extra stock. If the
  // shop counted jerricans and the screen showed weight, that is not a loss.
  const packs = q(
    `SELECT b.size_milli AS size, COALESCE(SUM(p.delta),0) AS filled
       FROM pack_moves p JOIN bundles b ON b.id = p.bundle_id
      WHERE p.item_id = ? GROUP BY b.size_milli HAVING filled <> 0 ORDER BY b.size_milli DESC`,
    it.id,
  );
  if (!packs.length) console.log("  nothing is pre-filled — it is all loose");
  else {
    let inPacks = 0;
    for (const p of packs) {
      inPacks += p.filled * p.size;
      console.log(`  ${String(p.filled).padStart(4)} × ${U(p.size, it.unit).padEnd(10)} = ${U(p.filled * p.size, it.unit)}`);
    }
    console.log(`  loose: ${U(total - inPacks, it.unit)}   ·   ALL TOGETHER: ${U(total, it.unit)}`);
    console.log("  Counting containers and reading the weight off the screen are");
    console.log("  two different questions. Both numbers above are the same stock.");
  }
}

head("4b. WHY CAN THIS NOT BE SOLD PAST ZERO?");
/*
  ASKED THREE TIMES, ABOUT UNGEROL, AND GUESSED AT TWICE.

  Selling past zero works for one product and refuses for another, and the
  reason is never on the screen that refuses. Three numbers interact: the
  shop rule, the allowance the item carries itself, and -- for a BUNDLE --
  the size of the container, because the allowance is a weight and half a
  borrowed drum is not a thing anybody carries. A 50 kg allowance against a
  170 kg drum buys floor(0.29) = none of it, while 20 kg containers divide
  cleanly and nobody notices anything wrong.

  No apostrophes anywhere in here: this whole script lives inside single
  quotes in the shell, and one would end it.
*/
const ruleRow = one(`SELECT value FROM settings WHERE key = ?`, "oversell_all");
const capRow = one(`SELECT value FROM settings WHERE key = ?`, "oversell_cap_milli");
const on = (ruleRow ? ruleRow.value : "1") !== "0";
const ruleCap = Number((capRow ? capRow.value : "0") || 0);
console.log(`  shop rule  : ${on ? "anything may be sold past zero" : "OFF -- only an allowance on the item counts"}`);
console.log(`  shop limit : ${on ? (ruleCap > 0 ? (ruleCap / 1000) + " per unit" : "no limit") : "n/a"}`);
console.log("");

for (const it of items) {
  const ownRow = one(`SELECT COALESCE(oversell_milli, 0) AS v FROM items WHERE id = ?`, it.id);
  const own = Number(ownRow ? ownRow.v : 0);
  // The same arithmetic allowanceOf() does, said out loud.
  const allowance = on ? (ruleCap > 0 ? Math.max(own, ruleCap) : Infinity) : own;
  console.log(`  #${it.id} ${it.name}`);
  console.log(`     allowance on the item : ${own > 0 ? U(own, it.unit) : "none set"}`);
  console.log(
    `     so it may go          : ${allowance === Infinity ? "as far as it takes" : U(allowance, it.unit)} past zero`,
  );
  if (allowance === 0) {
    warn("     IT MAY NOT GO PAST ZERO AT ALL -- shop rule off, no allowance on");
    warn("     the item. That is the refusal, and no container size is involved.");
  }
  const sizes = q(
    `SELECT size_milli AS size FROM bundles WHERE item_id = ? AND active = 1 ORDER BY size_milli DESC`,
    it.id,
  );
  for (const b of sizes) {
    const whole = allowance === Infinity ? Infinity : Math.floor(allowance / b.size);
    const says =
      whole === Infinity ? "any number" : whole === 0 ? "NONE -- bigger than the allowance" : String(whole);
    console.log(`     ${U(b.size, it.unit).padEnd(10)} may be fetched: ${says}`);
  }
  if (!sizes.length) console.log("     (no sizes -- sold loose, so the allowance applies as a weight)");
  console.log("");
}
console.log("  A size reading NONE is the whole answer: raise the shop limit above");
console.log("  that container, or set it to 0 for no limit, under Users and settings.");

head("5. SO WHERE DOES A DIFFERENCE COME FROM?");
console.log("  The system figure is not typed in anywhere — it is the sum of");
console.log("  section 2. If the shelf holds more than the system says, then one");
console.log("  of these happened and section 3 will show which:");
console.log("");
console.log("   a) Two products with the same name — see section 1.");
console.log("   b) A delivery that arrived and was never booked in. Commonest.");
console.log("   c) A batch recorded on the mixing board that was never mixed,");
console.log("      or mixed twice on paper. Look for batch_consume in section 3.");
console.log("   d) A sale rung up that was not handed over, or rung up twice.");
console.log("   e) Containers counted against a weight on screen — section 4.");
console.log("");
console.log("  And if the shelf holds LESS than the system says: goods out");
console.log("  without a sale, or a delivery booked that never arrived.");
console.log("");
console.log("  Put it right with a stock take, which records the correction and");
console.log("  who made it rather than quietly editing the past.");
'
