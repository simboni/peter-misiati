/**
 * Goods a customer brought back.
 *
 * A RETURN IS NOT A VOID. Voiding says the sale never happened — a mis-key, a
 * double entry — so everything goes back and the document is struck out. A
 * return says the sale DID happen and part of it has come back: one drum of
 * three, a week later. The invoice stands, because the customer still has the
 * other two, and `voidSale` cannot express any of that.
 *
 * WHAT THIS GETS RIGHT, AND WHY EACH ONE MATTERS HERE:
 *
 *   Per line, per quantity. Returns are nearly always partial.
 *
 *   Fit to sell, or not. This is a chemicals shop. A sealed drum goes back on
 *   the shelf; one that was opened, stood in the sun, or had something poured
 *   into it must never reach the next customer. A written-off line moves NO
 *   stock — the goods are gone and the shop is out what it handed back.
 *
 *   The cost it LEFT at. Stock must come back at the cost frozen on the sale
 *   line, not today's. Return a drum bought at 365 when the shelf now costs
 *   450 and valuing it at 450 invents money the shop never had.
 *
 *   Cash out and credit off the bill are different events. One empties the
 *   till and the other does not, so the day's takings must not confuse them.
 *
 *   Nothing comes back twice. Every line is checked against what has already
 *   been returned against it.
 */

import { all, get, run, tx, audit, postMovement } from "./db.ts";
import { formatKes, formatQty } from "./units.ts";

export class ReturnError extends Error {}

export interface ReturnLineInput {
  saleLineId: number;
  /** How much of it came back, in milli of the item's own unit. */
  qtyMilli: number;
  /** Whole containers, where the line was sold as containers. */
  units?: number;
  /** Fit to sell again. False writes it off and moves no stock. */
  restock: boolean;
  /** What was wrong with it, in the attendant's words. */
  condition?: string;
}

export interface ReturnInput {
  saleId: number;
  reason: string;
  lines: ReturnLineInput[];
  /** "refund" hands money back; "credit" takes it off what they owe. */
  settle: "refund" | "credit";
  /** Required when refunding. */
  method?: "cash" | "mpesa";
  userId: number;
}

export interface ReturnResult {
  returnId: number;
  refundCents: number;
  creditCents: number;
  restockedMilli: number;
  writtenOffCents: number;
}

interface LineRow {
  id: number;
  item_id: number | null;
  name_snapshot: string;
  units: number;
  qty_milli: number;
  line_total_cents: number;
  cost_cents: number;
}

/** How much of one sale line has already come back. */
export function alreadyReturned(saleLineId: number): number {
  return (
    get<{ n: number }>(
      `SELECT COALESCE(SUM(qty_milli), 0) AS n FROM return_lines WHERE sale_line_id = ?`,
      saleLineId,
    )?.n ?? 0
  );
}

export function recordReturn(input: ReturnInput): ReturnResult {
  const why = (input.reason ?? "").trim();
  if (!why) throw new ReturnError("Say why the goods came back.");
  if (!input.lines.length) throw new ReturnError("Nothing is being returned.");
  if (input.settle === "refund" && !input.method) {
    throw new ReturnError("Say whether the refund is cash or M-Pesa.");
  }

  return tx(() => {
    const sale = get<{ id: number; status: string; total_cents: number; paid_cents: number }>(
      `SELECT id, status, total_cents, paid_cents FROM sales WHERE id = ?`,
      input.saleId,
    );
    if (!sale) throw new ReturnError("That sale no longer exists.");
    if (sale.status === "voided") {
      throw new ReturnError("That sale was voided — everything already went back.");
    }

    /*
      WORKED OUT IN FULL BEFORE ANYTHING IS WRITTEN.

      The returns table is append-only like every other ledger here, so the
      row cannot be inserted and then corrected with the money once the lines
      are known — its own trigger refuses, which is how this was found. So
      the lines are checked and priced first, into memory, and the document
      is written once, complete.
    */
    interface Priced {
      line: ReturnLineInput;
      row: LineRow;
      refundCents: number;
      costCents: number;
    }

    const priced: Priced[] = [];
    let refundable = 0;

    for (const line of input.lines) {
      if (!Number.isInteger(line.qtyMilli) || line.qtyMilli <= 0) {
        throw new ReturnError("How much of it came back?");
      }

      const row = get<LineRow>(
        `SELECT id, item_id, name_snapshot, units, qty_milli, line_total_cents, cost_cents
           FROM sale_lines WHERE id = ? AND sale_id = ?`,
        line.saleLineId,
        input.saleId,
      );
      if (!row) throw new ReturnError("That line is not on this invoice.");

      /*
        Nothing comes back twice. Checked against every earlier return on this
        line, not just this one, or three separate half-returns would hand back
        more than was ever bought.
      */
      const left = row.qty_milli - alreadyReturned(line.saleLineId);
      if (line.qtyMilli > left) {
        throw new ReturnError(
          `Only ${formatQty(Math.max(0, left), "unit")} of ${row.name_snapshot} is still out — ` +
            `the rest has already come back.`,
        );
      }

      // Money and cost both scale with how much of the line returned, rounded
      // once on the whole line rather than per unit.
      const share = line.qtyMilli / row.qty_milli;
      const refundCents = Math.round(row.line_total_cents * share);
      const costCents = Math.round(row.cost_cents * share);
      refundable += refundCents;
      priced.push({ line, row, refundCents, costCents });
    }

    /*
      The money, and why the two halves are not the same event.

      A refund empties the till, so the day's takings must account for it. A
      credit moves no cash: it reduces what this customer owes, which here
      means the bill counts as more paid than it was. `sales.paid_cents` is
      deliberately NOT frozen by the append-only trigger, precisely so a
      balance can still be corrected.
    */
    let refundCents = 0;
    let creditCents = 0;

    if (input.settle === "refund") {
      refundCents = refundable;
    } else {
      const owed = Math.max(0, sale.total_cents - sale.paid_cents);
      /*
        A credit cannot exceed what is still owed on this invoice. Anything
        over it is money the shop is actually holding, so it has to be handed
        back rather than parked as a credit nobody can spend.
      */
      if (refundable > owed) {
        throw new ReturnError(
          `Only ${formatKes(owed)} is still owed on this invoice, and the goods come to ` +
            `${formatKes(refundable)}. The difference has to be refunded, not credited.`,
        );
      }
      creditCents = refundable;
    }

    const { lastInsertRowid: returnId } = run(
      `INSERT INTO returns (sale_id, user_id, reason, refund_cents, credit_cents, method)
       VALUES (?, ?, ?, ?, ?, ?)`,
      input.saleId,
      input.userId,
      why,
      refundCents,
      creditCents,
      input.settle === "refund" ? (input.method ?? null) : null,
    );

    let restockedMilli = 0;
    let writtenOffCents = 0;
    const said: string[] = [];

    for (const { line, row, refundCents: lineRefund, costCents } of priced) {
      run(
        `INSERT INTO return_lines (return_id, sale_line_id, item_id, units, qty_milli,
                                   refund_cents, cost_cents, restock, condition)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        returnId,
        line.saleLineId,
        row.item_id,
        Math.max(1, line.units ?? 1),
        line.qtyMilli,
        lineRefund,
        costCents,
        line.restock ? 1 : 0,
        (line.condition ?? "").trim(),
      );

      if (line.restock && row.item_id !== null) {
        /*
          Back on the shelf. Posted as an adjustment because the ledger's list
          of reasons cannot be extended without rebuilding the table on a live
          shop — see the note in schema.sql. The note names the return, and
          `return_lines` carries the exact record.
        */
        postMovement({
          itemId: row.item_id,
          deltaMilli: line.qtyMilli,
          reason: "adjustment",
          refType: "return",
          refId: Number(returnId),
          userId: input.userId,
          note: `returned: ${why}`,
        });
        restockedMilli += line.qtyMilli;
      } else {
        // Written off: the goods are gone and the money went back anyway.
        writtenOffCents += costCents;
      }

      said.push(
        `${row.name_snapshot} ${line.restock ? "back on the shelf" : "WRITTEN OFF"}` +
          (line.condition ? ` (${line.condition})` : ""),
      );
    }

    if (creditCents > 0) {
      run(`UPDATE sales SET paid_cents = paid_cents + ? WHERE id = ?`, creditCents, input.saleId);
    }

    audit(
      input.userId,
      "goods_returned",
      "sale",
      input.saleId,
      `${formatKes(refundable)} returned (${input.settle === "refund" ? `${input.method} refund` : "credited to the bill"}): ` +
        `${said.join("; ")} — ${why}`,
    );

    return {
      returnId: Number(returnId),
      refundCents,
      creditCents,
      restockedMilli,
      writtenOffCents,
    };
  });
}

export interface ReturnRecord {
  id: number;
  at: string;
  who: string;
  reason: string;
  refundCents: number;
  creditCents: number;
  method: string | null;
  lines: Array<{
    name: string;
    qtyMilli: number;
    unit: string;
    refundCents: number;
    restock: boolean;
    condition: string;
  }>;
}

/** Everything that has come back against one invoice, newest first. */
export function returnsForSale(saleId: number): ReturnRecord[] {
  const heads = all<{
    id: number;
    at: string;
    who: string;
    reason: string;
    refund_cents: number;
    credit_cents: number;
    method: string | null;
  }>(
    `SELECT r.id, r.at, COALESCE(u.name, 'someone') AS who, r.reason,
            r.refund_cents, r.credit_cents, r.method
       FROM returns r LEFT JOIN users u ON u.id = r.user_id
      WHERE r.sale_id = ? ORDER BY r.id DESC`,
    saleId,
  );

  return heads.map((h) => ({
    id: h.id,
    at: h.at,
    who: h.who,
    reason: h.reason,
    refundCents: h.refund_cents,
    creditCents: h.credit_cents,
    method: h.method,
    lines: all<{
      name: string;
      qty_milli: number;
      unit: string;
      refund_cents: number;
      restock: number;
      condition: string;
    }>(
      `SELECT sl.name_snapshot AS name, rl.qty_milli, rl.refund_cents, rl.restock, rl.condition,
              COALESCE(i.canonical_unit, '') AS unit
         FROM return_lines rl
         JOIN sale_lines sl ON sl.id = rl.sale_line_id
         LEFT JOIN items i ON i.id = rl.item_id
        WHERE rl.return_id = ? ORDER BY rl.id`,
      h.id,
    ).map((l) => ({
      name: l.name,
      qtyMilli: l.qty_milli,
      unit: l.unit,
      refundCents: l.refund_cents,
      restock: l.restock === 1,
      condition: l.condition,
    })),
  }));
}

export interface ReturnableLine {
  saleLineId: number;
  name: string;
  unit: string;
  /** What was sold on this line. */
  soldMilli: number;
  /** What is still out — sold, less anything already returned. */
  leftMilli: number;
  /** Whole containers, where it was sold that way. */
  units: number;
  /**
   * The size of one container, in milli, when this line went out as whole
   * sealed containers of that size — and 0 when it was weighed out loose.
   *
   * This is the difference between asking the attendant for "1" and asking
   * them for "20". The shop counts drums; the ledger counts kilos. The
   * screen must speak the first and store the second.
   */
  packMilli: number;
  /** What one container is called here: drum, jerrican, bag. */
  unitLabel: string;
  lineTotalCents: number;
}

/**
 * The lines of an invoice that can still come back, for the counter screen.
 *
 * A line already returned in full is still listed, with nothing left on it, so
 * the attendant can see it has been dealt with rather than wondering where it
 * went. The priced line of a recipe bundle has no item and no stock of its
 * own; it is returnable for the money, and the restock question simply does
 * not arise for it.
 */
export function returnableLines(saleId: number): ReturnableLine[] {
  return all<{
    id: number;
    name: string;
    unit: string;
    units: number;
    qty_milli: number;
    line_total_cents: number;
    size_milli: number | null;
    unit_label: string | null;
  }>(
    `SELECT sl.id, sl.name_snapshot AS name, sl.units, sl.qty_milli, sl.line_total_cents,
            COALESCE(i.canonical_unit, '') AS unit, i.size_milli, i.unit_label
       FROM sale_lines sl LEFT JOIN items i ON i.id = sl.item_id
      WHERE sl.sale_id = ? AND sl.line_total_cents > 0
      ORDER BY sl.id`,
    saleId,
  ).map((l) => {
    /*
      Was this line whole containers, or weight?

      Only one answer is safe: the quantity divides exactly into the item's
      own container size. Trusting `units` alone would ask for drums on a
      line of 7.5 kg scooped out of a drum, where units is 1 and the size
      means nothing. Trusting the size alone would do the same. Both must
      agree, and the arithmetic must come out even.
    */
    const size = l.size_milli ?? 0;
    const whole =
      size > 0 && l.units > 0 && l.qty_milli === size * l.units ? size : 0;
    return {
      saleLineId: l.id,
      name: l.name,
      unit: l.unit,
      soldMilli: l.qty_milli,
      leftMilli: Math.max(0, l.qty_milli - alreadyReturned(l.id)),
      units: l.units,
      packMilli: whole,
      unitLabel: l.unit_label ?? "",
      lineTotalCents: l.line_total_cents,
    };
  });
}
