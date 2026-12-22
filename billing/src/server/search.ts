/**
 * Global search — one query box over invoices, clients and items.
 *
 * Kept deliberately small: a handful of indexed LIKE scans with tight limits,
 * not a search engine. These tables are per-tenant and a busy vendor has
 * hundreds of rows, not millions, so the cost of LIKE '%term%' is a rounding
 * error next to the round-trip. If that stops being true the escape hatch is
 * SQLite FTS5 on a shadow table, not a bigger WHERE clause.
 */

import { and, eq, or, desc, sql, type AnyColumn } from "drizzle-orm";
import { schema, type DB } from "./db";
import type { Hit } from "@/lib/search";

export type { Hit };

/** SQLite LIKE is case-insensitive for ASCII, which is what we need here. */
function term(q: string): string {
  // Escape the LIKE wildcards so a user typing "50%" searches for a literal
  // "50%". Backslash first, or we would escape our own escapes.
  const cleaned = q.trim().replace(/[\\%_]/g, (c) => `\\${c}`);
  return `%${cleaned}%`;
}

/**
 * LIKE with an explicit ESCAPE clause.
 *
 * Drizzle's like() emits a bare LIKE, and SQLite then treats a backslash as an
 * ordinary character — so escaping the pattern without this would search for a
 * literal "\%" and silently find nothing. Values are still bound parameters;
 * this is about correctness for names like "50% off", not injection.
 */
function likeEsc(col: AnyColumn, pattern: string) {
  return sql`${col} LIKE ${pattern} ESCAPE '\\'`;
}

/**
 * Does this look like someone typing an amount? "20000", "20,000", "20000.50".
 * Used to decide whether to also match on invoice totals.
 */
function asAmountMinor(q: string): number | null {
  const t = q.trim().replace(/[, ]/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
  return Math.round(parseFloat(t) * 100);
}

const PER_GROUP = 6;

export async function globalSearch(db: DB, organizationId: string, q: string): Promise<Hit[]> {
  const query = q.trim();
  if (query.length < 2) return [];

  const t = term(query);
  const amount = asAmountMinor(query);

  // Invoices and quotations: by number, by client name, and by exact total when
  // the query parses as money — "20000" should find the 20,000 invoice.
  const docsP = db
    .select({
      id: schema.invoice.id,
      number: schema.invoice.number,
      type: schema.invoice.type,
      status: schema.invoice.status,
      total: schema.invoice.total,
      balanceDue: schema.invoice.balanceDue,
      currency: schema.invoice.currency,
      clientName: schema.client.name,
    })
    .from(schema.invoice)
    .innerJoin(schema.client, eq(schema.client.id, schema.invoice.clientId))
    .where(
      and(
        eq(schema.invoice.organizationId, organizationId),
        or(
          likeEsc(schema.invoice.number, t),
          likeEsc(schema.client.name, t),
          // What was actually billed. People remember "the laundry job", not
          // INV-0042, so the line text has to be searchable.
          sql`EXISTS (SELECT 1 FROM ${schema.invoiceLine} l
                      WHERE l.invoice_id = ${schema.invoice.id}
                        AND (l.title LIKE ${t} ESCAPE '\\' OR l.description LIKE ${t} ESCAPE '\\'))`,
          ...(amount !== null ? [eq(schema.invoice.total, amount)] : []),
        ),
      ),
    )
    .orderBy(desc(schema.invoice.createdAt))
    .limit(PER_GROUP * 2);

  const clientsP = db
    .select({
      id: schema.client.id,
      name: schema.client.name,
      email: schema.client.email,
      phone: schema.client.phone,
    })
    .from(schema.client)
    .where(
      and(
        eq(schema.client.organizationId, organizationId),
        or(
          likeEsc(schema.client.name, t),
          likeEsc(schema.client.email, t),
          likeEsc(schema.client.phone, t),
          likeEsc(schema.client.contactPerson, t),
        ),
      ),
    )
    .orderBy(schema.client.name)
    .limit(PER_GROUP);

  const itemsP = db
    .select({
      id: schema.item.id,
      name: schema.item.name,
      description: schema.item.description,
      unitPrice: schema.item.unitPrice,
      unit: schema.item.unit,
    })
    .from(schema.item)
    .where(
      and(
        eq(schema.item.organizationId, organizationId),
        eq(schema.item.active, true),
        or(
          likeEsc(schema.item.name, t),
          likeEsc(schema.item.description, t),
          likeEsc(schema.item.unit, t),
          // Typing a price found invoices and expenses but not items.
          ...(amount !== null ? [eq(schema.item.unitPrice, amount)] : []),
        ),
      ),
    )
    .orderBy(schema.item.name)
    .limit(PER_GROUP);

  // Receipts: the M-Pesa code is the thing people actually have in hand when
  // a client says "I paid, here's the code".
  const receiptsP = db
    .select({
      id: schema.payment.id,
      number: schema.payment.number,
      amount: schema.payment.amount,
      method: schema.payment.method,
      reference: schema.payment.reference,
      shareToken: schema.payment.shareToken,
      clientName: schema.client.name,
      currency: schema.invoice.currency,
    })
    .from(schema.payment)
    .leftJoin(schema.client, eq(schema.client.id, schema.payment.clientId))
    .leftJoin(schema.invoice, eq(schema.invoice.id, schema.payment.invoiceId))
    .where(
      and(
        eq(schema.payment.organizationId, organizationId),
        or(
          likeEsc(schema.payment.number, t),
          likeEsc(schema.payment.reference, t),
          likeEsc(schema.payment.note, t),
          likeEsc(schema.client.name, t),
          ...(amount !== null ? [eq(schema.payment.amount, amount)] : []),
        ),
      ),
    )
    .orderBy(desc(schema.payment.paidAt))
    .limit(PER_GROUP);

  const expensesP = db
    .select({
      id: schema.expense.id,
      description: schema.expense.description,
      payee: schema.expense.payee,
      category: schema.expense.category,
      amount: schema.expense.amount,
      expenseDate: schema.expense.expenseDate,
    })
    .from(schema.expense)
    .where(
      and(
        eq(schema.expense.organizationId, organizationId),
        or(
          likeEsc(schema.expense.description, t),
          likeEsc(schema.expense.payee, t),
          likeEsc(schema.expense.category, t),
          likeEsc(schema.expense.reference, t),
          likeEsc(schema.expense.notes, t),
          ...(amount !== null ? [eq(schema.expense.amount, amount)] : []),
        ),
      ),
    )
    .orderBy(desc(schema.expense.expenseDate))
    .limit(PER_GROUP);

  const creditNotesP = db
    .select({
      id: schema.creditNote.id,
      number: schema.creditNote.number,
      reason: schema.creditNote.reason,
      total: schema.creditNote.total,
      currency: schema.creditNote.currency,
      clientName: schema.client.name,
    })
    .from(schema.creditNote)
    .leftJoin(schema.client, eq(schema.client.id, schema.creditNote.clientId))
    .where(
      and(
        eq(schema.creditNote.organizationId, organizationId),
        or(
          likeEsc(schema.creditNote.number, t),
          likeEsc(schema.creditNote.reason, t),
          likeEsc(schema.client.name, t),
          ...(amount !== null ? [eq(schema.creditNote.total, amount)] : []),
        ),
      ),
    )
    .orderBy(desc(schema.creditNote.issueDate))
    .limit(PER_GROUP);

  const deliveryNotesP = db
    .select({
      id: schema.deliveryNote.id,
      number: schema.deliveryNote.number,
      receivedBy: schema.deliveryNote.receivedBy,
      status: schema.deliveryNote.status,
      clientName: schema.client.name,
    })
    .from(schema.deliveryNote)
    .leftJoin(schema.client, eq(schema.client.id, schema.deliveryNote.clientId))
    .where(
      and(
        eq(schema.deliveryNote.organizationId, organizationId),
        or(
          likeEsc(schema.deliveryNote.number, t),
          likeEsc(schema.deliveryNote.receivedBy, t),
          likeEsc(schema.deliveryNote.notes, t),
          likeEsc(schema.client.name, t),
        ),
      ),
    )
    .orderBy(desc(schema.deliveryNote.deliveryDate))
    .limit(PER_GROUP);

  const recurringP = db
    .select({
      id: schema.recurringInvoice.id,
      title: schema.recurringInvoice.title,
      frequency: schema.recurringInvoice.frequency,
      status: schema.recurringInvoice.status,
      clientName: schema.client.name,
    })
    .from(schema.recurringInvoice)
    .leftJoin(schema.client, eq(schema.client.id, schema.recurringInvoice.clientId))
    .where(
      and(
        eq(schema.recurringInvoice.organizationId, organizationId),
        or(
          likeEsc(schema.recurringInvoice.title, t),
          likeEsc(schema.client.name, t),
        ),
      ),
    )
    .limit(PER_GROUP);

  const [docs, clients, items, receipts, expenses, creditNotes, deliveryNotes, recurring] =
    await Promise.all([
      docsP,
      clientsP,
      itemsP,
      receiptsP,
      expensesP,
      creditNotesP,
      deliveryNotesP,
      recurringP,
    ]);

  const hits: Hit[] = [];

  for (const d of docs.slice(0, PER_GROUP * 2)) {
    const isQuote = d.type === "quotation";
    hits.push({
      kind: isQuote ? "quotation" : "invoice",
      id: d.id,
      title: d.number,
      subtitle: d.clientName,
      href: `/${isQuote ? "quotations" : "invoices"}/${d.id}`,
      amount: isQuote ? d.total : d.balanceDue > 0 ? d.balanceDue : d.total,
      currency: d.currency,
      status: d.status,
    });
  }

  for (const c of clients) {
    hits.push({
      kind: "client",
      id: c.id,
      title: c.name,
      subtitle: c.email || c.phone || "No contact details",
      href: `/clients/${c.id}`,
    });
  }

  for (const i of items) {
    hits.push({
      kind: "item",
      id: i.id,
      title: i.name,
      subtitle: i.description || `per ${i.unit}`,
      href: `/items/${i.id}`,
      amount: i.unitPrice,
    });
  }

  for (const r of receipts) {
    const how = [r.method === "mpesa" ? "M-Pesa" : r.method, r.reference].filter(Boolean).join(" · ");
    hits.push({
      kind: "receipt",
      id: r.id,
      title: r.number,
      subtitle: [r.clientName, how].filter(Boolean).join(" — ") || "Receipt",
      // Receipts have no in-app detail page; the share page is the receipt.
      href: `/d/${r.shareToken}`,
      amount: r.amount,
      currency: r.currency ?? "KES",
    });
  }

  for (const e of expenses) {
    hits.push({
      kind: "expense",
      id: e.id,
      title: e.description,
      subtitle: [e.payee, e.category].filter(Boolean).join(" · ") || "Expense",
      href: `/expenses/${e.id}/edit`,
      amount: e.amount,
    });
  }

  for (const c of creditNotes) {
    hits.push({
      kind: "credit-note",
      id: c.id,
      title: c.number,
      subtitle: [c.clientName, c.reason].filter(Boolean).join(" — ") || "Credit note",
      href: `/credit-notes/${c.id}`,
      amount: c.total,
      currency: c.currency,
    });
  }

  for (const d of deliveryNotes) {
    hits.push({
      kind: "delivery-note",
      id: d.id,
      title: d.number,
      subtitle: [d.clientName, d.receivedBy ? `received by ${d.receivedBy}` : null]
        .filter(Boolean)
        .join(" — ") || "Delivery note",
      href: `/delivery-notes/${d.id}`,
      status: d.status,
    });
  }

  for (const r of recurring) {
    hits.push({
      kind: "recurring",
      id: r.id,
      title: r.title || `${r.clientName ?? "Recurring"} — ${r.frequency}`,
      subtitle: [r.clientName, `repeats ${r.frequency}`].filter(Boolean).join(" · "),
      href: `/recurring/${r.id}/edit`,
      status: r.status,
    });
  }

  return hits;
}

export { SMART_QUERIES } from "@/lib/search";
