/**
 * Correcting an invoice after it has been issued.
 *
 * WHY THIS IS TWO DIFFERENT THINGS AND NOT ONE.
 *
 * An invoice here is a recorded sale, and the sales ledger cannot be
 * rewritten — that is the guarantee everything else in this system rests on.
 * But not every correction is the same kind of act:
 *
 *   WHO AND WHAT IT SAYS — the customer it is for, the note on it. Changing
 *   these corrects a DOCUMENT. No goods moved, no money changed hands, and
 *   the database has always allowed it: `sales_no_money_update` freezes the
 *   total, the time, the tier and the device id, and deliberately leaves
 *   these alone.
 *
 *   WHAT IT IS WORTH — quantities, prices, lines. Changing these would
 *   rewrite stock and cash that have already moved. A drum left the shelf
 *   and the books say so. Those go through void-and-reissue instead, which
 *   reverses the stock and the money properly and leaves both documents
 *   standing.
 *
 * THE ONE THIS CLOSES FIRST. The shop's own ledger carries a sale voided at
 * 09:42 with the reason "TO NAME IT" — an attendant cancelled a perfectly
 * good sale and typed it again because there was no way to attach a
 * customer afterwards. That void then landed on a different day from the
 * sale, which is what made a morning's stock figures impossible to read.
 * Naming a customer is not a reason to cancel a sale.
 *
 * Anyone signed in may correct an invoice, and every correction is written
 * to the audit log with who, when, and the old value beside the new one. The
 * log is the control, so it must never be optional.
 */

import { all, get, run, tx, audit } from "./db.ts";

export class InvoiceEditError extends Error {}

export interface InvoiceEdit {
  /** Leave undefined to change nothing; null clears the customer. */
  customerId?: number | null;
  note?: string;
}

/** Read back for the log, so the entry says what it was as well as what it is. */
interface Before {
  id: number;
  status: string;
  invoice_no: string | null;
  customer_id: number | null;
  note: string;
}

const nameOf = (id: number | null): string =>
  id === null
    ? "nobody"
    : (get<{ name: string }>(`SELECT name FROM customers WHERE id = ?`, id)?.name ??
      `customer ${id}`);

/**
 * Change the details of an issued invoice. Money and quantities are not
 * touched here and cannot be — see the note at the top of this file.
 */
export function editInvoiceDetails(saleId: number, edit: InvoiceEdit, userId: number): void {
  return tx(() => {
    const before = get<Before>(
      `SELECT id, status, invoice_no, customer_id, COALESCE(note, '') AS note
         FROM sales WHERE id = ?`,
      saleId,
    );
    if (!before) throw new InvoiceEditError("That invoice does not exist.");

    /*
      A voided invoice is a record of something that did not happen, and
      correcting the customer on it would be editing history for no purpose.
      The corrected one is the live document.
    */
    if (before.status === "voided") {
      throw new InvoiceEditError(
        "That invoice is voided. Correct the one that replaced it, not this one.",
      );
    }

    const changes: string[] = [];

    if (edit.customerId !== undefined && edit.customerId !== before.customer_id) {
      if (edit.customerId !== null) {
        const exists = get<{ id: number }>(`SELECT id FROM customers WHERE id = ?`, edit.customerId);
        if (!exists) throw new InvoiceEditError("That customer is not on the books.");
      }
      /*
        An unpaid invoice IS the customer's debt — the debt lives on the sale
        row, not in a separate table. So moving the invoice moves what is
        owed, which is exactly what the shop wants when the wrong name was
        picked, and exactly why it has to be written down.
      */
      run(`UPDATE sales SET customer_id = ? WHERE id = ?`, edit.customerId, saleId);
      changes.push(`customer: ${nameOf(before.customer_id)} → ${nameOf(edit.customerId)}`);
    }

    if (edit.note !== undefined) {
      const next = edit.note.trim();
      if (next !== before.note) {
        run(`UPDATE sales SET note = ? WHERE id = ?`, next, saleId);
        changes.push(`note: ${before.note || "(none)"} → ${next || "(none)"}`);
      }
    }

    if (!changes.length) return;

    audit(
      userId,
      "invoice_edited",
      "sale",
      saleId,
      `${before.invoice_no ?? `sale ${saleId}`}: ${changes.join("; ")}`,
    );
  });
}

export interface InvoiceEditEntry {
  at: string;
  who: string;
  detail: string;
}

/** Every correction made to this invoice, newest first, for the screen. */
export function invoiceEdits(saleId: number): InvoiceEditEntry[] {
  return all<InvoiceEditEntry>(
    `SELECT a.at, COALESCE(u.name, 'someone') AS who, a.detail
       FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
      WHERE a.entity = 'sale' AND a.entity_id = ? AND a.action = 'invoice_edited'
      ORDER BY a.id DESC`,
    saleId,
  );
}
