"use client";

import { useActionState, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { SubmitButton } from "./submit-button";
import { QuantityInput } from "./quantity-input";
import { useModKey } from "@/lib/use-mod-key";
import { saveInvoiceAction, type FormState } from "@/server/actions/invoices";
import { calcTotals } from "@/server/totals";
import { parseAmount, parseQty, parseRate, formatMoney } from "@/server/money";
import { AutoTextarea } from "./auto-textarea";
import {
  clearDraft,
  draftAgo,
  draftHasContent,
  draftKey,
  draftTime,
  loadDraft,
  saveDraft,
  type Draft,
} from "@/lib/draft";
import type { Client, Item, Invoice, InvoiceLine } from "@/server/db/schema";

type EditorLine = {
  key: string;
  itemId: string;
  title: string;
  description: string;
  quantity: string;
  unitPrice: string;
  taxRate: string;
};

let counter = 0;
const newKey = () => `l${counter++}`;
// VAT starts blank — the user enters a rate only if the line is taxable.
const emptyLine = (): EditorLine => ({
  key: newKey(),
  itemId: "",
  title: "",
  description: "",
  quantity: "1",
  unitPrice: "",
  taxRate: "",
});

/** yyyy-mm-dd `base` plus n days, in local time. */
function addDays(base: string, n: number): string {
  const d = base ? new Date(base + "T00:00:00") : new Date();
  if (isNaN(d.getTime())) return "";
  d.setDate(d.getDate() + n);
  return toDateInput(d);
}

function toDateInput(d?: Date | null): string {
  if (!d) return "";
  return new Date(d).toISOString().slice(0, 10);
}

export function InvoiceEditor({
  type,
  clients,
  items,
  defaultCurrency,
  defaultVatRateBps,
  defaultTerms,
  defaultDueDays = 30,
  invoice,
  lines: existingLines,
}: {
  type: "invoice" | "quotation";
  clients: Pick<Client, "id" | "name" | "currency">[];
  items: Pick<Item, "id" | "name" | "description" | "unitPrice" | "taxRateBps" | "unit">[];
  defaultCurrency: string;
  defaultVatRateBps: number;
  defaultTerms: string;
  /** Payment terms: a new invoice falls due this many days after issue. */
  defaultDueDays?: number;
  invoice?: Invoice;
  lines?: InvoiceLine[];
}) {
  const [state, formAction] = useActionState<FormState, FormData>(saveInvoiceAction, {});
  const noun = type === "quotation" ? "Quotation" : "Invoice";
  const backHref = type === "quotation" ? "/quotations" : "/invoices";

  const [lines, setLines] = useState<EditorLine[]>(() =>
    existingLines && existingLines.length
      ? existingLines.map((l) => ({
          key: newKey(),
          itemId: l.itemId ?? "",
          title: l.title ?? l.description,
          description: l.title ? l.description : "",
          quantity: String(l.quantityMilli / 1000),
          unitPrice: (l.unitPrice / 100).toFixed(2),
          taxRate: String(l.taxRateBps / 100),
        }))
      : [emptyLine()],
  );

  const [discountType, setDiscountType] = useState<string>(invoice?.discountType ?? "");
  const [discountValue, setDiscountValue] = useState<string>(
    invoice?.discountType === "percent"
      ? String((invoice?.discountValue ?? 0) / 100)
      : invoice?.discountType === "fixed"
        ? ((invoice?.discountValue ?? 0) / 100).toFixed(2)
        : "",
  );
  const [depositType, setDepositType] = useState<string>(invoice?.depositType ?? "none");
  const [depositValue, setDepositValue] = useState<string>(
    invoice?.depositType === "percent"
      ? String((invoice?.depositValue ?? 0) / 100)
      : invoice?.depositType === "fixed"
        ? ((invoice?.depositValue ?? 0) / 100).toFixed(2)
        : "",
  );
  const [currency, setCurrency] = useState<string>(invoice?.currency ?? defaultCurrency);
  // Dates are controlled so the quick-term chips can drive them, and so a new
  // invoice starts with a real due date instead of none at all.
  const [issueDate, setIssueDate] = useState<string>(
    toDateInput(invoice?.issueDate) || toDateInput(new Date()),
  );
  const [dueDate, setDueDate] = useState<string>(
    invoice ? toDateInput(invoice.dueDate) : addDays(toDateInput(new Date()), defaultDueDays),
  );
  const [clientId, setClientId] = useState<string>(invoice?.clientId ?? "");
  const [showMore, setShowMore] = useState<boolean>(
    Boolean(invoice?.discountType) || (invoice?.depositType && invoice.depositType !== "none") || Boolean(invoice?.notes) || Boolean(invoice?.terms),
  );
  // Only one item card is expanded at a time; earlier ones collapse to a
  // compact row so the form stays short as more items are added.
  const [expandedKey, setExpandedKey] = useState<string>(() => lines[lines.length - 1]?.key ?? "");

  function updateLine(key: string, patch: Partial<EditorLine>) {
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  }
  function pickItem(key: string, itemId: string) {
    const it = items.find((i) => i.id === itemId);
    if (!it) return updateLine(key, { itemId: "" });
    updateLine(key, {
      itemId,
      title: it.name,
      description: it.description ?? "",
      unitPrice: (it.unitPrice / 100).toFixed(2),
      taxRate: String(it.taxRateBps / 100),
    });
  }
  // Set when a line is added or duplicated, so the effect below can put the
  // caret in the new line's name field — both a courtesy and a necessity,
  // since a keyboard user has nowhere to type otherwise.
  const [focusNewLine, setFocusNewLine] = useState(false);

  const addLine = () => {
    const l = emptyLine();
    setLines((ls) => [...ls, l]);
    setExpandedKey(l.key);
    setFocusNewLine(true);
  };
  const removeLine = (key: string) =>
    setLines((ls) => {
      if (ls.length <= 1) return ls;
      const next = ls.filter((l) => l.key !== key);
      if (key === expandedKey) setExpandedKey(next[next.length - 1].key);
      return next;
    });

  /** Copy a line in place — the fastest way to bill five similar things. */
  const duplicateLine = (key: string) => {
    const i = lines.findIndex((l) => l.key === key);
    if (i === -1) return;
    const copy = { ...lines[i], key: newKey() };
    setLines([...lines.slice(0, i + 1), copy, ...lines.slice(i + 1)]);
    setExpandedKey(copy.key);
    setFocusNewLine(true);
  };

  const formRef = useRef<HTMLFormElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const mod = useModKey();

  /**
   * Enter moves to the next field. It does NOT submit.
   *
   * A form with a submit button submits on Enter from any single-line input —
   * that is plain HTML, and it meant typing an item name and pressing Enter
   * filed the whole half-written invoice as a draft. It is the likeliest
   * source of the abandoned drafts sitting in production, and it is a
   * miserable thing to discover by accident.
   *
   * Textareas keep Enter as a newline (the description field says so), a
   * focused button still works, and deliberate saving is the bar at the
   * bottom or the advertised modifier+Enter.
   */
  const onFormKeyDown = (e: React.KeyboardEvent<HTMLFormElement>) => {
    if (e.key !== "Enter" || e.metaKey || e.ctrlKey || e.altKey) return;
    const el = e.target as HTMLElement | null;
    if (!el || el.tagName !== "INPUT") return;
    const input = el as HTMLInputElement;
    if (["submit", "button", "reset", "checkbox", "radio"].includes(input.type)) return;

    e.preventDefault();

    // Behave like Tab, so Enter keeps its "I'm done with this field" meaning.
    const form = formRef.current;
    if (!form) return;
    const fields = Array.from(
      form.querySelectorAll<HTMLElement>("input, select, textarea"),
    ).filter(
      (f) =>
        !(f as HTMLInputElement).disabled &&
        (f as HTMLInputElement).type !== "hidden" &&
        f.offsetParent !== null,
    );
    const i = fields.indexOf(input);
    const next = i >= 0 ? fields[i + (e.shiftKey ? -1 : 1)] : undefined;
    next?.focus();
    if (next instanceof HTMLInputElement) next.select();
  };

  // ---------------------------------------------------------------- drafts --
  // Everything typed here lived only in React state, so a dropped network took
  // the whole document with it. Now every change is mirrored to this device.
  const DKEY = draftKey(type, invoice?.id);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [offer, setOffer] = useState<Draft | null>(null);
  const [restored, setRestored] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [offline, setOffline] = useState(false);
  // Suppresses the autosave until the restore decision is made, so a pristine
  // form cannot overwrite the draft it is about to offer back.
  const ready = useRef(false);

  /** Read the four uncontrolled inputs straight off the form. */
  const readFields = (): Record<string, string> => {
    const f = formRef.current;
    if (!f) return {};
    const out: Record<string, string> = {};
    for (const n of ["issueDate", "dueDate", "notes", "terms"]) {
      const el = f.elements.namedItem(n) as HTMLInputElement | HTMLTextAreaElement | null;
      if (el) out[n] = el.value;
    }
    return out;
  };

  const applyDraft = (d: Draft) => {
    setLines(
      d.lines.length
        ? d.lines.map((l) => ({ ...l, key: newKey() }))
        : [emptyLine()],
    );
    setClientId(d.clientId);
    setCurrency(d.currency);
    setDiscountType(d.discountType);
    setDiscountValue(d.discountValue);
    setDepositType(d.depositType);
    setDepositValue(d.depositValue);
    setShowMore(d.showMore);
    // The dates are controlled, so they must go through state — writing
    // el.value would be wiped by the next render.
    if (typeof d.fields.issueDate === "string") setIssueDate(d.fields.issueDate);
    if (typeof d.fields.dueDate === "string") setDueDate(d.fields.dueDate);
    // Notes and terms are uncontrolled and have to be written directly.
    const f = formRef.current;
    if (f) {
      for (const n of ["notes", "terms"]) {
        const v = d.fields[n];
        if (typeof v !== "string") continue;
        const el = f.elements.namedItem(n) as HTMLInputElement | HTMLTextAreaElement | null;
        if (el) el.value = v;
      }
    }
    setRestored(true);
    setOffer(null);
    ready.current = true;
  };

  // On mount: a new document restores silently (there is nothing to lose and
  // getting the work straight back is the point). Editing an EXISTING document
  // only offers, because the saved version may have moved on and silently
  // overwriting someone's real invoice with a stale draft is unforgivable.
  useEffect(() => {
    const d = loadDraft(DKEY);
    if (d && draftHasContent(d)) {
      if (invoice) setOffer(d);
      else {
        applyDraft(d);
        return;
      }
    }
    ready.current = true;
    // Mount only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Autosave, debounced. Cheap enough to run on every keystroke's settle.
  useEffect(() => {
    if (!ready.current || submitted) return;
    const t = setTimeout(() => {
      const okSave = saveDraft(DKEY, {
        clientId,
        currency,
        discountType,
        discountValue,
        depositType,
        depositValue,
        showMore,
        lines: lines.map(({ key: _k, ...rest }) => rest),
        fields: readFields(),
      });
      if (okSave) setSavedAt(Date.now());
    }, 500);
    return () => clearTimeout(t);
  }, [lines, clientId, currency, discountType, discountValue, depositType, depositValue, showMore, issueDate, dueDate, submitted, DKEY]);

  // A successful save redirects, unmounting this component with no error set.
  // That is the only reliable "it worked" signal a Server Action gives us.
  useEffect(() => {
    return () => {
      if (submitted && !state.error) clearDraft(DKEY);
    };
  }, [submitted, state.error, DKEY]);

  // Tell them the truth about the network, rather than letting a submit fail
  // mysteriously the way it did before.
  useEffect(() => {
    const sync = () => setOffline(!navigator.onLine);
    sync();
    window.addEventListener("online", sync);
    window.addEventListener("offline", sync);
    return () => {
      window.removeEventListener("online", sync);
      window.removeEventListener("offline", sync);
    };
  }, []);

  // Last line of defence for a tab closed mid-edit.
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (submitted || !savedAt) return;
      e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [submitted, savedAt]);

  useEffect(() => {
    if (!focusNewLine) return;
    titleRef.current?.focus();
    titleRef.current?.select();
    setFocusNewLine(false);
  }, [focusNewLine]);

  /**
   * Keyboard shortcuts for someone invoicing all day.
   *
   * Bound to the window, NOT to the form. A form-scoped handler only sees keys
   * that bubble from a focused descendant, and duplicating a line unmounts the
   * input you were in — focus falls to <body> and every subsequent shortcut is
   * silently swallowed. The shortcuts would work exactly once.
   *
   * All three preventDefault, since the browser claims ⌘D (bookmark) and ⌘I.
   * The palette renders a [role=dialog]; while that is open it owns the
   * keyboard and this handler stands down.
   */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      if (document.querySelector('[role="dialog"]')) return;
      const key = e.key.toLowerCase();
      if (key === "enter") {
        e.preventDefault();
        formRef.current?.requestSubmit();
      } else if (key === "d") {
        e.preventDefault();
        if (expandedKey) duplicateLine(expandedKey);
      } else if (key === "i") {
        e.preventDefault();
        addLine();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // `lines` and `expandedKey` are read inside, so the closure must be fresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lines, expandedKey]);

  const totals = useMemo(
    () =>
      calcTotals({
        lines: lines.map((l) => ({
          quantityMilli: parseQty(l.quantity),
          unitPrice: parseAmount(l.unitPrice),
          taxRateBps: parseRate(l.taxRate),
        })),
        discountType: (discountType || null) as "percent" | "fixed" | null,
        discountValue: discountType === "percent" ? parseRate(discountValue) : parseAmount(discountValue),
        depositType: depositType as "none" | "percent" | "fixed",
        depositValue: depositType === "percent" ? parseRate(depositValue) : parseAmount(depositValue),
      }),
    [lines, discountType, discountValue, depositType, depositValue],
  );

  const linesJson = JSON.stringify(
    lines.map((l) => ({
      itemId: l.itemId || null,
      title: l.title,
      description: l.description,
      quantity: l.quantity,
      unitPrice: l.unitPrice,
      taxRate: l.taxRate,
    })),
  );

  const cur = currency;
  const money = (n: number) => formatMoney(n, cur);

  return (
    <form
      ref={formRef}
      action={formAction}
      onKeyDown={onFormKeyDown}
      onSubmit={() => setSubmitted(true)}
      className="pb-40 sm:pb-36"
    >
      {/* Unsaved work found on this device, for a document that already
          exists. Never applied without a click — the stored version may be
          newer than this draft. */}
      {offer && (
        <div className="card mb-4 border-amber-200 bg-amber-50 p-4">
          <p className="text-sm font-semibold text-amber-900">
            You have unsaved changes from {draftAgo(offer.savedAt)}
          </p>
          <p className="mt-0.5 text-xs text-amber-800">
            {`They were kept on this device when the ${noun.toLowerCase()} wasn't saved — a lost connection, or a closed tab. Restoring replaces what you see now.`}
          </p>
          <div className="mt-3 flex gap-2">
            <button
              type="button"
              onClick={() => applyDraft(offer)}
              className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-bold text-white"
            >
              Restore them
            </button>
            <button
              type="button"
              onClick={() => {
                clearDraft(DKEY);
                setOffer(null);
                ready.current = true;
              }}
              className="rounded-lg px-3 py-1.5 text-xs font-medium text-amber-900 hover:bg-amber-100"
            >
              Discard
            </button>
          </div>
        </div>
      )}

      {restored && (
        <div className="card mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 border-brand-200 bg-brand-50 p-3">
          <span className="text-sm font-semibold text-brand-900">Restored your unsaved work.</span>
          <span className="text-xs text-brand-800">
            {`This ${noun.toLowerCase()} wasn't saved last time, so we kept it on this device.`}
          </span>
          <button
            type="button"
            onClick={() => {
              clearDraft(DKEY);
              setLines([emptyLine()]);
              setClientId("");
              setRestored(false);
            }}
            className="ml-auto rounded-lg px-2.5 py-1 text-xs font-medium text-brand-800 hover:bg-brand-100"
          >
            Start blank instead
          </button>
        </div>
      )}

      {offline && (
        <div className="card mb-4 border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          <b>You&apos;re offline.</b> Keep typing — everything is being kept on this device, and
          nothing will be lost. Save once your connection is back.
        </div>
      )}

      <input type="hidden" name="type" value={type} />
      {invoice && <input type="hidden" name="id" value={invoice.id} />}
      <input type="hidden" name="lines" value={linesJson} />
      <input type="hidden" name="clientId" value={clientId} />
      <input type="hidden" name="discountType" value={discountType} />
      <input type="hidden" name="discountValue" value={discountValue} />
      <input type="hidden" name="depositType" value={depositType} />
      <input type="hidden" name="depositValue" value={depositValue} />
      <input type="hidden" name="currency" value={currency} />

      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
        {/* ---------------- Left: the form ---------------- */}
        <div className="space-y-5">
          {/* Client + meta */}
          <section className="card p-5 sm:p-6">
            <div className="mb-4 flex items-center justify-between">
              <label className="label mb-0" htmlFor="clientSel">Bill to</label>
              {/* Padded to a real tap target: a 16px-tall link is a miss
                  waiting to happen on a phone. */}
              <Link href="/clients/new" className="tap-target -mr-2 inline-flex min-h-9 items-center justify-center rounded-lg px-2 py-2 text-xs font-semibold text-brand-700 hover:bg-brand-50">
                ＋ New client
              </Link>
            </div>
            <select
              id="clientSel"
              className="input"
              value={clientId}
              onChange={(e) => {
                setClientId(e.target.value);
                const c = clients.find((x) => x.id === e.target.value);
                if (c) setCurrency(c.currency);
              }}
              required
            >
              <option value="" disabled>Choose a client…</option>
              {clients.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
            {clients.length === 0 && (
              <p className="mt-2 text-xs text-amber-700">
                No clients yet — <Link href="/clients/new" className="underline">add one first</Link>.
              </p>
            )}

            <div className="mt-4 grid gap-4 sm:grid-cols-3">
              <div>
                <label className="label" htmlFor="issueDate">Issue date</label>
                <input id="issueDate" name="issueDate" type="date" className="input"
                  value={issueDate} onChange={(e) => setIssueDate(e.target.value)} />
              </div>
              {type === "invoice" && (
                <div>
                  <label className="label" htmlFor="dueDate">Due date</label>
                  <input id="dueDate" name="dueDate" type="date" className="input"
                    value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
                  {/* Quick terms. Typing a date on a phone keypad is the worst
                      input in the form, and the due date is the field the
                      whole reminders engine depends on. */}
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {[
                      { label: "On receipt", days: 0 },
                      { label: "7d", days: 7 },
                      { label: "14d", days: 14 },
                      { label: "30d", days: 30 },
                    ].map((t) => {
                      const on = dueDate === addDays(issueDate, t.days);
                      return (
                        <button
                          key={t.label}
                          type="button"
                          onClick={() => setDueDate(addDays(issueDate, t.days))}
                          className={`tap-target min-h-9 rounded-full border px-3.5 py-2 text-xs font-semibold transition-colors ${
                            on ? "border-brand-500 bg-brand-50 text-brand-700" : "border-line text-muted hover:text-ink"
                          }`}
                        >
                          {t.label}
                        </button>
                      );
                    })}
                  </div>
                  {!dueDate && (
                    <p className="mt-1 text-[11px] text-amber-700">
                      Without a due date this invoice can&apos;t be chased automatically.
                    </p>
                  )}
                </div>
              )}
              <div>
                <label className="label" htmlFor="currencySel">Currency</label>
                <select id="currencySel" className="input" value={currency} onChange={(e) => setCurrency(e.target.value)}>
                  {["KES", "USD", "EUR", "GBP", "UGX", "TZS"].map((c) => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
              </div>
            </div>
          </section>

          {/* Items */}
          <section className="space-y-3">
            <div className="flex items-center justify-between px-1">
              <h2 className="text-sm font-semibold uppercase tracking-wide text-muted">Items &amp; services</h2>
              <span className="text-xs text-muted">{lines.length} line{lines.length === 1 ? "" : "s"}</span>
            </div>

            {lines.map((l, idx) => {
              const amount = parseAmount(l.unitPrice) * (parseQty(l.quantity) / 1000);
              const collapsed = l.key !== expandedKey;
              if (collapsed) {
                return (
                  <div key={l.key} className="card flex items-center gap-3 p-3">
                    <span className="grid h-6 w-6 flex-none place-items-center rounded-full bg-brand-50 text-xs font-bold text-brand-700">{idx + 1}</span>
                    <button type="button" onClick={() => setExpandedKey(l.key)} className="min-w-0 flex-1 text-left">
                      <span className="block truncate text-sm font-medium text-ink">{l.title || l.description || "Untitled item"}</span>
                      <span className="block truncate text-xs text-muted">{parseQty(l.quantity) / 1000} × {money(parseAmount(l.unitPrice))}</span>
                    </button>
                    <span className="flex-none text-sm font-semibold tabular-nums text-ink">{money(Math.round(amount))}</span>
                    <button type="button" onClick={() => setExpandedKey(l.key)} aria-label="Edit item"
                      className="flex-none rounded-lg px-2 py-1 text-xs font-medium text-brand-700 hover:bg-brand-50">Edit</button>
                    <button type="button" onClick={() => removeLine(l.key)} disabled={lines.length === 1} aria-label="Remove item"
                      className="flex-none rounded-lg px-2 py-1 text-xs font-medium text-muted hover:text-red-600 disabled:opacity-40">✕</button>
                  </div>
                );
              }
              return (
                <div key={l.key} className="card p-4 ring-1 ring-brand-100">
                  <div className="mb-3 flex items-center justify-between">
                    <span className="grid h-6 w-6 place-items-center rounded-full bg-brand-600 text-xs font-bold text-white">{idx + 1}</span>
                    <div className="flex items-center gap-1">
                      <button type="button" onClick={() => duplicateLine(l.key)} title="Duplicate this line (⌘D)"
                        className="rounded-lg px-2 py-1 text-xs font-medium text-muted hover:bg-canvas hover:text-ink">Duplicate</button>
                      <button type="button" onClick={() => removeLine(l.key)} disabled={lines.length === 1}
                        className="rounded-lg px-2 py-1 text-xs font-medium text-muted hover:text-red-600 disabled:opacity-40">Remove</button>
                    </div>
                  </div>

                  {items.length > 0 && (
                    <select className="input mb-2 text-sm" value={l.itemId} onChange={(e) => pickItem(l.key, e.target.value)} aria-label="Pick a saved item">
                      <option value="">＋ Pick a saved item (autofills)</option>
                      {items.map((it) => (
                        <option key={it.id} value={it.id}>{it.name} — {money(it.unitPrice)}</option>
                      ))}
                    </select>
                  )}

                  <input className="input font-medium" ref={titleRef} placeholder="Product / service name *" value={l.title}
                    onChange={(e) => updateLine(l.key, { title: e.target.value, itemId: "" })} />
                  <AutoTextarea className="input mt-2 text-sm" placeholder="Description — press Enter for a new line" value={l.description}
                    onChange={(v) => updateLine(l.key, { description: v })} />

                  {/* Qty takes a full row on a phone: with the -/+ buttons in
                      place, a third of a 390px screen left the number clipped
                      to about 25px and unreadable. */}
                  <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
                    <Field label="Qty" className="col-span-2 sm:col-span-1">
                      <QuantityInput value={l.quantity} onChange={(v) => updateLine(l.key, { quantity: v })} />
                    </Field>
                    <Field label={`Rate (${cur})`}>
                      <input className="input text-right" inputMode="decimal" placeholder="0.00" value={l.unitPrice}
                        onChange={(e) => updateLine(l.key, { unitPrice: e.target.value })} />
                    </Field>
                    <Field label="VAT %">
                      <input className="input text-right" inputMode="decimal" value={l.taxRate}
                        placeholder={defaultVatRateBps ? String(defaultVatRateBps / 100) : "0"}
                        onChange={(e) => updateLine(l.key, { taxRate: e.target.value })} />
                    </Field>
                  </div>

                  <div className="mt-3 flex items-center justify-between border-t border-line pt-3">
                    <span className="text-xs text-muted">Line total</span>
                    <span className="font-semibold tabular-nums text-ink">{money(Math.round(amount))}</span>
                  </div>
                </div>
              );
            })}

            <button type="button" onClick={addLine}
              className="w-full rounded-xl border-2 border-dashed border-line py-3 text-sm font-semibold text-brand-700 transition-colors hover:border-brand-300 hover:bg-brand-50">
              ＋ Add another item
            </button>

            {/* A shortcut nobody knows about may as well not exist. */}
            <p className="hidden items-center justify-center gap-3 text-[11px] text-muted lg:flex">
              <span><Kbd>{mod}</Kbd><Kbd>I</Kbd> add item</span>
              <span><Kbd>{mod}</Kbd><Kbd>D</Kbd> duplicate</span>
              <span><Kbd>{mod}</Kbd><Kbd>↵</Kbd> save</span>
            </p>

            {/* Say it plainly. Someone who has lost work once needs to see
                that it is being kept, not be asked to trust that it is. */}
            {savedAt && !submitted && (
              <p className="flex items-center justify-center gap-1.5 text-[11px] text-muted">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"
                  className="h-3 w-3 text-brand-600" aria-hidden>
                  <path d="M20 6L9 17l-5-5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                Kept on this device at {draftTime(savedAt)} — safe if your connection drops
              </p>
            )}
          </section>

          {/* More options (progressive disclosure) */}
          <section className="card overflow-hidden">
            <button type="button" onClick={() => setShowMore((s) => !s)}
              className="flex w-full items-center justify-between px-5 py-4 text-left">
              <span className="text-sm font-semibold text-ink">Discount, deposit &amp; notes</span>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className={`h-4 w-4 text-muted transition-transform ${showMore ? "rotate-180" : ""}`}>
                <path d="M6 9l6 6 6-6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
            {showMore && (
              <div className="space-y-4 border-t border-line p-5">
                <div>
                  <label className="label">Discount</label>
                  <div className="flex gap-2">
                    <select className="input w-40" value={discountType} onChange={(e) => setDiscountType(e.target.value)}>
                      <option value="">No discount</option>
                      <option value="percent">Percent %</option>
                      <option value="fixed">Fixed amount</option>
                    </select>
                    {discountType && (
                      <input className="input" inputMode="decimal" placeholder={discountType === "percent" ? "e.g. 10" : "0.00"}
                        value={discountValue} onChange={(e) => setDiscountValue(e.target.value)} />
                    )}
                  </div>
                </div>
                {type === "invoice" && (
                  <div>
                    <label className="label">Deposit / downpayment required</label>
                    <div className="flex gap-2">
                      <select className="input w-40" value={depositType} onChange={(e) => setDepositType(e.target.value)}>
                        <option value="none">None</option>
                        <option value="percent">Percent %</option>
                        <option value="fixed">Fixed amount</option>
                      </select>
                      {depositType !== "none" && (
                        <input className="input" inputMode="decimal" placeholder={depositType === "percent" ? "e.g. 50" : "0.00"}
                          value={depositValue} onChange={(e) => setDepositValue(e.target.value)} />
                      )}
                    </div>
                  </div>
                )}
                <div>
                  <label className="label" htmlFor="notes">Notes (visible to client)</label>
                  <textarea id="notes" name="notes" rows={2} className="input" defaultValue={invoice?.notes ?? ""} />
                </div>
                <div>
                  <label className="label" htmlFor="terms">Terms</label>
                  <textarea id="terms" name="terms" rows={2} className="input" defaultValue={invoice?.terms ?? defaultTerms} />
                </div>
              </div>
            )}
          </section>
        </div>

        {/* ---------------- Right: sticky summary (desktop) ---------------- */}
        <aside className="hidden lg:block">
          <div className="card sticky top-6 p-6">
            <h2 className="text-sm font-semibold uppercase tracking-wide text-muted">{noun} summary</h2>
            <dl className="mt-4 space-y-2.5 text-sm">
              <Row label="Subtotal" value={money(totals.subtotal)} />
              {totals.discountAmount > 0 && <Row label="Discount" value={`− ${money(totals.discountAmount)}`} />}
              <Row label="VAT" value={money(totals.taxTotal)} />
              <div className="my-2 border-t border-line" />
              <Row label="Total" value={money(totals.total)} strong />
              {type === "invoice" && totals.depositAmount > 0 && (
                <>
                  <Row label="Deposit due now" value={money(totals.depositAmount)} accent />
                  <Row label="Balance later" value={money(totals.total - totals.depositAmount)} />
                </>
              )}
            </dl>
            {state.error && <p className="mt-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{state.error}</p>}
            {/* Saving lives in the bar at the bottom of the screen, which is
                always visible. A second set of buttons up here only raised the
                question of whether the two did the same thing. */}
            <p className="mt-5 text-xs text-muted">
              Save using the bar at the bottom of the screen.
            </p>
            <Link href={backHref} className="btn-ghost mt-3 w-full py-2.5">Cancel</Link>
          </div>
        </aside>
      </div>

      {/* ---------------- Save bar ----------------
          Always on screen, at every size. Saving used to be a button in a
          sidebar card that scrolled away on a long invoice, and a second one
          in a bar that only appeared on phones — so on a desktop with twenty
          line items there was no visible way to save at all. One bar, always
          there, saying plainly what each button does and how to do it from
          the keyboard. */}
      <div className="editor-actionbar fixed inset-x-0 bottom-0 z-30 border-t-2 border-brand-100 bg-surface/95 shadow-[0_-4px_20px_-8px_rgba(0,0,0,0.18)] backdrop-blur">
        {state.error && (
          <p className="mx-3 mt-2 rounded-lg bg-red-50 px-3 py-1.5 text-xs font-medium text-red-700">{state.error}</p>
        )}
        {/* Stacked on a phone, side by side from sm: up. Sharing one row on a
            390px screen squeezed the total to "KES 2,50…", and the amount is
            the single most important thing in this bar. */}
        <div className="mx-auto flex max-w-5xl flex-col gap-2 p-3 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-4 sm:px-5">
          <div className="min-w-0 flex-1">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-muted">
              {noun} total
            </p>
            <p className="truncate text-xl font-extrabold tabular-nums text-ink sm:text-2xl">
              {money(totals.total)}
            </p>
            {/* The save state, in the one place the eye is already going. */}
            {/* One line, never wrapping: on a phone this sits beside the
                buttons and a three-line status pushed them off-centre. */}
            <p className="mt-0.5 flex items-center gap-1.5 truncate text-[11px] text-muted">
              <span
                className={`inline-block h-1.5 w-1.5 flex-none rounded-full ${
                  savedAt && !submitted ? "bg-amber-500" : "bg-slate-300"
                }`}
              />
              <span className="truncate">
                {savedAt && !submitted ? "Not saved yet" : "Nothing to save yet"}
                <span className="hidden sm:inline">
                  {savedAt && !submitted ? " — kept safe on this device" : ""}
                </span>
              </span>
            </p>
          </div>

          <div className="flex w-full items-center gap-2 sm:w-auto sm:flex-none">
            <SubmitButton
              name="intent"
              value="draft"
              title="Save and come back to it later"
              className="flex-1 justify-center rounded-xl border border-line bg-surface px-4 py-3 text-sm font-bold text-ink transition-transform active:scale-95 sm:flex-none"
              pendingText="Saving…"
            >
              Save draft
            </SubmitButton>
            <SubmitButton
              name="intent"
              value="send"
              title="Save, then send it to your client"
              className="btn-primary flex-1 justify-center rounded-xl px-5 py-3 text-sm font-bold sm:flex-none"
              pendingText="Saving…"
            >
              Save &amp; send →
            </SubmitButton>
          </div>

          {/* The shortcut, spelled out rather than hidden in a tooltip. */}
          <p className="hidden w-full items-center justify-end gap-1.5 text-[11px] text-muted sm:flex">
            or press
            <kbd className="rounded border border-line px-1.5 py-0.5 font-sans text-[10px] font-bold text-ink">{mod}</kbd>
            <kbd className="rounded border border-line px-1.5 py-0.5 font-sans text-[10px] font-bold text-ink">↵</kbd>
            to save at any time
          </p>
        </div>
      </div>
    </form>
  );
}

function Kbd({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="mx-0.5 rounded border border-line px-1 py-0.5 font-sans text-[10px] font-semibold text-ink">
      {children}
    </kbd>
  );
}

function Field({ label, children, className = "" }: { label: string; children: React.ReactNode; className?: string }) {
  return (
    <label className={`block ${className}`}>
      <span className="mb-1 block text-[11px] font-medium text-muted">{label}</span>
      {children}
    </label>
  );
}

function Row({ label, value, strong, accent }: { label: string; value: string; strong?: boolean; accent?: boolean }) {
  return (
    <div className="flex items-center justify-between">
      <dt className={accent ? "text-brand-700" : "text-muted"}>{label}</dt>
      <dd className={`tabular-nums ${strong ? "text-xl font-extrabold text-ink" : accent ? "font-semibold text-brand-700" : "text-ink"}`}>{value}</dd>
    </div>
  );
}
