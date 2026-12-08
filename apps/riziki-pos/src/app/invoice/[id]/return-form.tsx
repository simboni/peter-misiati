"use client";

/**
 * Taking goods back, at the counter, with the customer standing there.
 *
 * Folded shut, like the correction panel beside it: most people open an
 * invoice to print it or to take money, and a return is the rare errand.
 *
 * THE ONE QUESTION THIS SCREEN EXISTS TO ASK. For every line that comes
 * back, is it fit to sell again? A sealed drum goes on the shelf; one that
 * was opened, stood in the sun or had something poured into it must never
 * reach the next customer. The choice is deliberately not defaulted away
 * from the attendant and deliberately not buried — it is two buttons on
 * every line, and the writing-off one says what it means.
 */

import { useActionState, useState } from "react";
import { Button, Field, inputClass, Alert } from "@/components/ui";
import { formatKes, formatQty } from "@/lib/units";
import { recordReturnAction, type ReturnState } from "./actions";

const EMPTY: ReturnState = {};

export interface ReturnableLineView {
  saleLineId: number;
  name: string;
  unit: string;
  soldMilli: number;
  leftMilli: number;
  /** Non-zero when this line went out as whole containers of that size. */
  packMilli: number;
  unitLabel: string;
  lineTotalCents: number;
}

export interface PastReturn {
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

export function ReturnForm({
  saleId,
  lines,
  past,
  balanceCents,
}: {
  saleId: number;
  lines: ReturnableLineView[];
  past: PastReturn[];
  balanceCents: number;
}) {
  const [open, setOpen] = useState(false);
  const [state, action, pending] = useActionState(recordReturnAction, EMPTY);
  // Nothing may be credited that is not still owed, so a settled invoice is
  // offered a refund only — saying so here beats being refused after typing.
  const [settle, setSettle] = useState(balanceCents > 0 ? "credit" : "refund");

  const anythingLeft = lines.some((l) => l.leftMilli > 0);

  return (
    <div className="no-print">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border border-line bg-surface px-4 text-sm font-bold text-brand-dark transition-colors hover:bg-wash"
      >
        <svg viewBox="0 0 24 24" aria-hidden className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 10h12a4 4 0 0 1 0 8h-3 M3 10l4-4 M3 10l4 4" />
        </svg>
        {/* The count belongs on the shut button, where it is the only hint
            that anything has come back. Open, the list below says it. */}
        {open
          ? "Close"
          : past.length
            ? `Goods came back · ${past.length} return${past.length === 1 ? "" : "s"}`
            : "Goods came back"}
      </button>

      {open ? (
        <div className="mt-2 rounded-2xl border border-line bg-surface p-4">
          {anythingLeft ? (
            <form action={action} className="space-y-4">
              <input type="hidden" name="saleId" value={saleId} />

              {lines.map((l) => (
                <div key={l.saleLineId} className="rounded-xl border border-line bg-white p-3">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="text-sm font-bold text-brand-deep">{l.name}</span>
                    <span className="text-[11px] text-muted tnum">
                      {l.packMilli > 0
                        ? `${l.soldMilli / l.packMilli} × ${formatQty(l.packMilli, l.unit)} sold`
                        : `${formatQty(l.soldMilli, l.unit)} sold`}{" "}
                      · {formatKes(l.lineTotalCents)}
                    </span>
                  </div>

                  {l.leftMilli <= 0 ? (
                    <p className="mt-1 text-[11px] font-semibold text-muted">
                      All of this has already come back.
                    </p>
                  ) : (
                    <>
                      <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
                        {/*
                          THE SHOP COUNTS CONTAINERS. A drum that comes back
                          is "1", not "20". Where the line went out as whole
                          sealed containers the box asks for containers and
                          `step="1"` refuses half of one; where it was weighed
                          out of a drum it asks for the weight. The hidden
                          `per:` field carries the size, so the server turns
                          either answer into the same milli the ledger wants
                          without having to guess which question was asked.
                        */}
                        <Field
                          label={
                            l.packMilli > 0
                              ? `How many came back (${l.unitLabel || "containers"})`
                              : `How much came back (${l.unit || "units"})`
                          }
                        >
                          <input
                            className={`${inputClass} tnum`}
                            name={`qty:${l.saleLineId}`}
                            type="number"
                            min="0"
                            max={l.packMilli > 0 ? l.leftMilli / l.packMilli : l.leftMilli / 1000}
                            step={l.packMilli > 0 ? "1" : "any"}
                            placeholder="0"
                            defaultValue=""
                          />
                        </Field>
                        {/* The size of one container, or 0 when the box
                            asked for a weight. Zero is the signal, so the
                            server never has to guess whether a 1 kg answer
                            meant one tin or one kilo. */}
                        <input
                          type="hidden"
                          name={`per:${l.saleLineId}`}
                          value={l.packMilli}
                        />
                        <Field label="Can it be sold again?">
                          <select className={inputClass} name={`fit:${l.saleLineId}`} defaultValue="1">
                            <option value="1">Yes, back on the shelf</option>
                            <option value="0">No, write it off</option>
                          </select>
                        </Field>
                      </div>
                      <input
                        className={`${inputClass} mt-2`}
                        name={`condition:${l.saleLineId}`}
                        placeholder="What was wrong with it? (seal broken, wrong grade…)"
                        maxLength={120}
                      />
                      <p className="mt-1 text-[11px] text-muted tnum">
                        {l.packMilli > 0
                          ? `${l.leftMilli / l.packMilli} × ${formatQty(l.packMilli, l.unit)} still out.`
                          : `${formatQty(l.leftMilli, l.unit)} of this is still out.`}
                      </p>
                    </>
                  )}
                </div>
              ))}

              <Field label="Why did it come back?" hint="This goes on the record and cannot be changed afterwards.">
                <input className={inputClass} name="reason" required maxLength={160} />
              </Field>

              <Field label="The money">
                <select
                  className={inputClass}
                  name="settle"
                  value={settle}
                  onChange={(e) => setSettle(e.target.value)}
                >
                  <option value="credit" disabled={balanceCents <= 0}>
                    Take it off this bill
                    {balanceCents <= 0 ? " — nothing left owing" : ` — ${formatKes(balanceCents)} owing`}
                  </option>
                  <option value="refund">Hand the money back</option>
                </select>
              </Field>

              {settle === "refund" ? (
                <Field label="How it goes back">
                  <select className={inputClass} name="method" defaultValue="cash">
                    <option value="cash">Cash out of the till</option>
                    <option value="mpesa">M-Pesa</option>
                  </select>
                </Field>
              ) : null}

              {state.error ? <Alert tone="bad">{state.error}</Alert> : null}

              <p className="text-xs text-muted">
                Anything written off never goes back on the shelf, and the shop carries its cost.
                A return cannot be edited afterwards — enter a correcting one instead.
              </p>

              <Button type="submit" className="w-full" disabled={pending}>
                {pending ? "Recording…" : "Record the return"}
              </Button>
            </form>
          ) : (
            <p className="text-sm text-muted">
              Everything on this invoice has already come back.
            </p>
          )}

          {past.length ? (
            <div className="mt-4 border-t border-line pt-3">
              <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-muted">
                What has come back
              </p>
              <ul className="space-y-2 text-[11px] text-muted">
                {past.map((r) => (
                  <li key={r.id}>
                    <span className="tnum">{r.at.slice(0, 16)}</span> · {r.who} ·{" "}
                    {r.refundCents > 0
                      ? `${formatKes(r.refundCents)} back by ${r.method ?? "cash"}`
                      : `${formatKes(r.creditCents)} off the bill`}
                    {" — "}
                    {r.reason}
                    <ul className="mt-0.5 pl-3">
                      {r.lines.map((l, i) => (
                        <li key={i}>
                          {formatQty(l.qtyMilli, l.unit)} {l.name} ·{" "}
                          {l.restock ? "back on the shelf" : "written off"}
                          {l.condition ? ` (${l.condition})` : ""}
                        </li>
                      ))}
                    </ul>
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
