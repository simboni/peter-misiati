"use client";

/**
 * Correcting the details on an invoice that is already issued.
 *
 * Folded away by default. Most people opening an invoice are printing it or
 * taking money, and a form that is open by default invites a change nobody
 * meant to make — so this is a line you have to press, under the document
 * rather than above it.
 *
 * What it will not do is as important as what it will. Quantities and prices
 * are not here: those are stock and cash that already moved, and they are
 * corrected by voiding this invoice and issuing a new one. The panel says so
 * rather than leaving somebody hunting for a field that does not exist.
 */

import { useActionState, useState } from "react";
import { Button, Field, inputClass, Alert } from "@/components/ui";
import { correctInvoiceAction, type CorrectState } from "./actions";

const EMPTY: CorrectState = {};

export interface EditEntry {
  at: string;
  who: string;
  detail: string;
}

export function CorrectInvoiceForm({
  saleId,
  customerId,
  note,
  customers,
  history,
}: {
  saleId: number;
  customerId: number | null;
  note: string;
  customers: Array<{ id: number; name: string }>;
  history: EditEntry[];
}) {
  const [open, setOpen] = useState(false);
  const [state, action, pending] = useActionState(correctInvoiceAction, EMPTY);

  return (
    <div className="no-print">
      {/*
        Reads as a thing you can press, because the first version was a bare
        line of text at the foot of the page and the shop could not find it.
        Full width and outlined: unmistakable at a glance, still quiet enough
        that nobody opening the invoice to print it feels pushed towards it.
      */}
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border border-line bg-surface px-4 text-sm font-bold text-brand-dark transition-colors hover:bg-wash"
      >
        <svg viewBox="0 0 24 24" aria-hidden className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 20h9 M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
        </svg>
        {open ? "Close" : "Correct this invoice"}
        {history.length ? ` · ${history.length} correction${history.length === 1 ? "" : "s"}` : ""}
      </button>

      {open ? (
        <div className="mt-2 rounded-2xl border border-line bg-surface p-4">
          <form action={action} className="space-y-3">
            <input type="hidden" name="saleId" value={saleId} />

            <Field
              label="Who it is for"
              hint="Changing this moves the invoice, and anything still owed on it, to that customer."
            >
              <select className={inputClass} name="customerId" defaultValue={customerId ?? ""}>
                <option value="">Nobody — a walk-in</option>
                {customers.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </Field>

            <Field label="Note on the invoice" hint="An order number, a reference, anything the customer needs to see.">
              <input className={inputClass} name="note" defaultValue={note} maxLength={200} />
            </Field>

            {state.error ? <Alert tone="bad">{state.error}</Alert> : null}

            <p className="text-xs text-muted">
              What it is WORTH cannot be changed here. Quantities and prices are goods and money
              that already moved, so a wrong amount is put right by voiding this invoice and
              issuing a corrected one — both stay on the record. Every correction below is kept
              with who made it.
            </p>

            <Button type="submit" className="w-full" disabled={pending}>
              {pending ? "Saving…" : "Save the correction"}
            </Button>
          </form>

          {history.length ? (
            <div className="mt-4 border-t border-line pt-3">
              <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-muted">
                What has been corrected
              </p>
              <ul className="space-y-1.5 text-[11px] text-muted">
                {history.map((h, i) => (
                  <li key={`${h.at}-${i}`}>
                    <span className="tnum">{h.at.slice(0, 16)}</span> · {h.who} · {h.detail}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
