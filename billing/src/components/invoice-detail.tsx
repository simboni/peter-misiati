import Link from "next/link";
import { StatusBadge } from "./status-badge";
import { SubmitButton } from "./submit-button";
import { RecordPaymentForm } from "./record-payment-form";
import { formatMoney, formatQty, formatRate } from "@/server/money";
import { fmtDate } from "@/server/queries";
import {
  setInvoiceStatusAction,
  convertQuotationAction,
  deleteInvoiceAction,
} from "@/server/actions/invoices";
import { deletePaymentAction } from "@/server/actions/payments";
import { EmailPdfButton } from "./email-pdf-button";
import { WhatsAppShareButton } from "./whatsapp-share-button";
import { supportEmail } from "@/lib/flags";
import { PaidCelebration } from "./paid-celebration";
import type { PdfIssuer } from "@/lib/invoice-pdf";
import type { Invoice, InvoiceLine, Client, Payment } from "@/server/db/schema";

const METHOD_LABELS: Record<string, string> = {
  mpesa: "M-Pesa",
  cash: "Cash",
  bank: "Bank transfer",
  cheque: "Cheque",
  card: "Card",
  other: "Other",
};

export function InvoiceDetail({
  invoice,
  lines,
  client,
  payments,
  error,
  sent,
  paidToken,
  justSaved,
  pdfEnabled,
  pro,
  issuer,
}: {
  invoice: Invoice;
  lines: InvoiceLine[];
  client: Client | null;
  payments: Payment[];
  error?: string;
  sent?: boolean;
  /** Share token of a receipt just created, from ?paid=… */
  paidToken?: string;
  /** Arrived here from "Save & send", so lead with sending. */
  justSaved?: boolean;
  pdfEnabled?: boolean;
  pro?: boolean;
  issuer: PdfIssuer;
}) {
  // The receipt the ?paid= token refers to, so the banner can name it.
  const receiptJustMade = paidToken ? payments.find((p) => p.shareToken === paidToken) ?? null : null;
  const isQuote = invoice.type === "quotation";
  const cur = invoice.currency;
  const base = isQuote ? "quotations" : "invoices";
  const depositMet = invoice.amountPaid >= invoice.depositAmount && invoice.depositAmount > 0;
  const noun = isQuote ? "quotation" : "invoice";
  // Phone hero + timeline. Display only: the figures come from the ledger.
  const now = Date.now();
  const dueMs = invoice.dueDate ? new Date(invoice.dueDate).getTime() : null;
  const dayDiff = dueMs == null ? null : Math.round((dueMs - now) / 86_400_000);
  const settled = invoice.amountPaid + invoice.creditedAmount;
  const pct = invoice.total > 0 ? Math.min(100, Math.round((settled / invoice.total) * 100)) : 0;
  const open = !isQuote && invoice.status !== "void" && invoice.status !== "draft" && invoice.balanceDue > 0;
  const lastPayment = payments.length ? [...payments].sort((a, b) => +new Date(b.paidAt) - +new Date(a.paidAt))[0] : null;
  const dueLine =
    isQuote || invoice.status === "void"
      ? null
      : invoice.balanceDue <= 0
        ? "Paid in full"
        : dayDiff == null
          ? "No due date"
          : dayDiff < 0
            ? `${-dayDiff} day${dayDiff === -1 ? "" : "s"} overdue`
            : dayDiff === 0
              ? "Due today"
              : `Due in ${dayDiff} day${dayDiff === 1 ? "" : "s"}`;
  const label = `${isQuote ? "Quotation" : "Invoice"} ${invoice.number}`;
  const mailto = `mailto:${supportEmail()}?subject=${encodeURIComponent("Custom branding for my invoices")}`;

  return (
    <div className="space-y-6">
      {paidToken && !isQuote && invoice.balanceDue <= 0 && receiptJustMade && (
        <PaidCelebration amountText={formatMoney(invoice.total, cur)} />
      )}

      {/* Phone hero: who, how much is still owed, and how far along it is. */}
      <section className="app-only flex-col gap-3 rounded-2xl bg-gradient-to-br from-brand-600 to-brand-800 p-5 text-white shadow-lg">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="truncate text-sm font-medium text-white/80">{client?.name ?? "No client"}</p>
            <p className="text-xs text-white/70">{label}</p>
          </div>
          <span className="rounded-full bg-white/15 px-2.5 py-1 text-xs font-bold capitalize">{invoice.status}</span>
        </div>
        <div>
          <p className="text-xs font-medium uppercase tracking-wide text-white/70">
            {isQuote ? "Quoted" : invoice.balanceDue > 0 ? "Balance due" : "Total"}
          </p>
          <p className="tp-amt text-[2rem] font-extrabold leading-tight tabular-nums">
            {formatMoney(isQuote || invoice.balanceDue <= 0 ? invoice.total : invoice.balanceDue, cur)}
          </p>
          {dueLine && (
            <p className={`mt-0.5 text-sm font-semibold ${dayDiff != null && dayDiff < 0 && invoice.balanceDue > 0 ? "text-amber-200" : "text-white/85"}`}>{dueLine}</p>
          )}
        </div>
        {!isQuote && invoice.total > 0 && invoice.status !== "void" && (
          <div>
            <div className="h-2 overflow-hidden rounded-full bg-white/20" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Paid so far">
              <div className="h-full rounded-full bg-white" style={{ width: `${pct}%` }} />
            </div>
            <div className="mt-1.5 flex justify-between text-xs text-white/80">
              <span className="tp-amt">Paid {formatMoney(invoice.amountPaid, cur)}</span>
              <span className="tp-amt">of {formatMoney(invoice.total, cur)}</span>
            </div>
            {invoice.depositAmount > 0 && (
              <p className="mt-1 text-xs font-semibold text-white/90">
                {depositMet ? "✔ Deposit received" : `Deposit ${formatMoney(invoice.depositAmount, cur)} awaited`}
              </p>
            )}
          </div>
        )}
      </section>

      {/* Free-plan branding notice — vendor-only, never on the document itself */}
      {!pro && (
        <div className="no-print rounded-xl border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-800">
          <b>TallyPay is free forever.</b> Before you send, note that this {noun} and its email carry
          TallyPay branding. Want your own company branding on invoices and emails instead?{" "}
          <a href={mailto} className="font-semibold text-brand-800 underline">Contact us</a> to set it up.
        </div>
      )}

      {/* Action bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="web-only flex items-center gap-3">
          <h1 className="text-2xl font-bold text-ink">{invoice.number}</h1>
          <StatusBadge status={invoice.status} />
        </div>
        <div className="tp-actions flex flex-wrap gap-2">
          <WhatsAppShareButton
            path={`/d/${invoice.shareToken}`}
            label={`${isQuote ? "Quotation" : "Invoice"} ${invoice.number}`}
            phone={client?.phone}
            amountText={formatMoney(invoice.total, cur)}
            size="sm"
          />
          <Link href={`/d/${invoice.shareToken}`} className="btn-ghost btn-sm" target="_blank">
            View / Print
          </Link>
          {pdfEnabled && (
            <a href={`/d/${invoice.shareToken}/pdf`} className="btn-ghost btn-sm" target="_blank" rel="noreferrer">
              Download PDF
            </a>
          )}
          <EmailPdfButton invoice={invoice} lines={lines} client={client} issuer={issuer} />
          {invoice.amountPaid === 0 && (
            <Link href={`/${base}/${invoice.id}/edit`} className="btn-ghost btn-sm">
              Edit
            </Link>
          )}
          {invoice.status === "draft" && (
            <form action={setInvoiceStatusAction}>
              <input type="hidden" name="id" value={invoice.id} />
              <input type="hidden" name="status" value="sent" />
              <SubmitButton className="btn-ghost btn-sm" pendingText="Marking…">Mark as sent</SubmitButton>
            </form>
          )}
          {isQuote && invoice.status !== "accepted" && (
            <form action={convertQuotationAction}>
              <input type="hidden" name="id" value={invoice.id} />
              <SubmitButton className="btn-primary btn-sm" pendingText="Converting…">Convert to invoice</SubmitButton>
            </form>
          )}
          {!isQuote && invoice.status !== "void" && invoice.amountPaid === 0 && (
            <form action={setInvoiceStatusAction}>
              <input type="hidden" name="id" value={invoice.id} />
              <input type="hidden" name="status" value="void" />
              <SubmitButton className="btn-ghost btn-sm" pendingText="Voiding…">Void</SubmitButton>
            </form>
          )}
          {invoice.amountPaid === 0 && (
            <form action={deleteInvoiceAction}>
              <input type="hidden" name="id" value={invoice.id} />
              <input type="hidden" name="type" value={invoice.type} />
              <SubmitButton className="btn-danger btn-sm" pendingText="Deleting…">Delete</SubmitButton>
            </form>
          )}
        </div>
      </div>

      {error === "cannot-delete" && (
        <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
          Paid documents can’t be deleted — void it instead to keep your records intact.
        </p>
      )}
      {sent && (
        <p className="rounded-lg bg-brand-50 px-3 py-2 text-sm text-brand-700">
          Emailed to {client?.email ?? "the client"}.
        </p>
      )}

      {/* Saved via "Save & send": name the next step instead of leaving the
          vendor to find the share buttons. Seven drafts sat unsent for months
          in production; the gap between saving and sending is where invoices
          go to die. */}
      {justSaved && (
        <div className="card border-brand-200 bg-brand-50 p-4">
          <p className="text-sm font-semibold text-brand-900">
            Saved. Now send it to {client?.name ?? "your client"}.
          </p>
          <p className="mt-0.5 text-xs text-brand-800">
            Until you send it this stays a draft, and nobody is expecting to pay it.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {client?.phone && (
              <WhatsAppShareButton
                path={`/d/${invoice.shareToken}`}
                label={`${isQuote ? "Quotation" : "Invoice"} ${invoice.number}`}
                phone={client.phone}
                amountText={formatMoney(invoice.total, cur)}
                size="sm"
              />
            )}
            <Link
              href={`/d/${invoice.shareToken}`}
              target="_blank"
              className="rounded-lg border border-brand-300 bg-surface px-3 py-1.5 text-xs font-bold text-brand-800"
            >
              Preview what they&apos;ll see
            </Link>
          </div>
        </div>
      )}

      {/* Payment recorded. Previously this view was never reached: the action
          redirected to the receipt's public page, which has no way back into
          the app. The receipt is now one tap away and you are still here. */}
      {paidToken && (
        <div className="card border-brand-200 bg-brand-50 p-4">
          <p className="text-sm font-semibold text-brand-900">
            Payment recorded{receiptJustMade ? ` — receipt ${receiptJustMade.number} created` : ""}.
          </p>
          <p className="mt-0.5 text-xs text-brand-800">
            {invoice.balanceDue > 0
              ? `${formatMoney(invoice.balanceDue, cur)} still outstanding on this invoice.`
              : "This invoice is now fully paid."}
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <a
              href={`/d/${paidToken}`}
              target="_blank"
              rel="noreferrer"
              className="rounded-lg bg-brand-600 px-3 py-1.5 text-xs font-bold text-white"
            >
              View receipt
            </a>
            {client?.phone && (
              <WhatsAppShareButton
                path={`/d/${paidToken}`}
                label={`Receipt ${receiptJustMade?.number ?? ""}`.trim()}
                phone={client.phone}
                amountText={formatMoney(receiptJustMade?.amount ?? 0, cur)}
                size="sm"
              />
            )}
            <Link href="/receipts" className="rounded-lg px-2.5 py-1.5 text-xs font-medium text-brand-800 hover:bg-brand-100">
              All receipts
            </Link>
          </div>
        </div>
      )}
      {error === "no-email" && (
        <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
          This client has no email address. Add one on the client record, or share the link / WhatsApp instead.
        </p>
      )}
      {error && !["cannot-delete", "no-email"].includes(error) && (
        <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>
      )}

      <div className="grid gap-6 lg:grid-cols-[1fr_320px] [&>*]:min-w-0">
        {/* Document body */}
        <div className="card p-4 sm:p-6">
          <div className="mb-6 flex flex-wrap justify-between gap-4">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-muted">Bill to</p>
              <p className="mt-1 font-semibold text-ink">{client?.name ?? "—"}</p>
              {client?.email && <p className="text-sm text-muted">{client.email}</p>}
              {client?.phone && <p className="text-sm text-muted">{client.phone}</p>}
              {client?.kraPin && <p className="text-sm text-muted">KRA PIN: {client.kraPin}</p>}
            </div>
            <div className="text-sm sm:text-right">
              <p className="text-muted">
                Issued: <span className="text-ink">{fmtDate(invoice.issueDate)}</span>
              </p>
              {!isQuote && (
                <p className="text-muted">
                  Due: <span className="text-ink">{fmtDate(invoice.dueDate)}</span>
                </p>
              )}
            </div>
          </div>

          {/* Phones: each line as a row, amount right. The table needs 520px. */}
          <ul className="divide-y divide-line sm:hidden">
            {lines.map((l) => (
              <li key={l.id} className="flex items-start justify-between gap-3 py-3">
                <div className="min-w-0">
                  <p className="font-medium text-ink">{l.title || l.description}</p>
                  {l.title && l.description ? <p className="text-xs text-muted">{l.description}</p> : null}
                  <p className="mt-0.5 text-xs text-muted tabular-nums">
                    {formatQty(l.quantityMilli)} × {formatMoney(l.unitPrice, cur)} · VAT {formatRate(l.taxRateBps)}%
                  </p>
                </div>
                <p className="tp-amt flex-none font-semibold tabular-nums text-ink">{formatMoney(l.lineSubtotal, cur)}</p>
              </li>
            ))}
          </ul>
          <div className="hidden overflow-x-auto sm:block">
            <table className="w-full min-w-[520px]">
              <thead className="border-b border-line">
                <tr>
                  <th className="th">Description</th>
                  <th className="th text-right">Qty</th>
                  <th className="th text-right">Unit price</th>
                  <th className="th text-right">VAT</th>
                  <th className="th text-right">Amount</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {lines.map((l) => (
                  <tr key={l.id}>
                    <td className="td">
                      <div className="font-medium text-ink">{l.title || l.description}</div>
                      {l.title && l.description ? (
                        <div className="text-xs text-muted">{l.description}</div>
                      ) : null}
                    </td>
                    <td className="td text-right tabular-nums">{formatQty(l.quantityMilli)}</td>
                    <td className="td text-right tabular-nums">{formatMoney(l.unitPrice, cur)}</td>
                    <td className="td text-right text-muted">{formatRate(l.taxRateBps)}%</td>
                    <td className="td text-right tabular-nums">{formatMoney(l.lineSubtotal, cur)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="mt-4 flex justify-end">
            <dl className="w-full max-w-xs space-y-1.5 text-sm">
              <Row label="Subtotal" value={formatMoney(invoice.subtotal, cur)} />
              {invoice.discountAmount > 0 && (
                <Row label="Discount" value={`− ${formatMoney(invoice.discountAmount, cur)}`} />
              )}
              <Row label="VAT" value={formatMoney(invoice.taxTotal, cur)} />
              <div className="border-t border-line pt-1.5">
                <Row label="Total" value={formatMoney(invoice.total, cur)} strong />
              </div>
              {!isQuote && (
                <>
                  <Row label="Paid" value={formatMoney(invoice.amountPaid, cur)} />
                  <Row label="Balance due" value={formatMoney(invoice.balanceDue, cur)} accent />
                </>
              )}
            </dl>
          </div>

          {(invoice.notes || invoice.terms) && (
            <div className="mt-6 space-y-2 border-t border-line pt-4 text-sm text-muted">
              {invoice.notes && <p>{invoice.notes}</p>}
              {invoice.terms && <p className="text-xs">{invoice.terms}</p>}
            </div>
          )}
        </div>

        {/* Side: deposit + payments (invoices only) */}
        {!isQuote && (
          <div className="space-y-6">
            {invoice.depositAmount > 0 && (
              <div className="card p-5">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted">
                  Deposit / downpayment
                </p>
                <p className="mt-1 text-2xl font-bold text-ink">{formatMoney(invoice.depositAmount, cur)}</p>
                <p className="mt-1 text-sm">
                  {depositMet ? (
                    <span className="text-brand-700">✔ Deposit received</span>
                  ) : (
                    <span className="text-amber-700">Awaiting deposit</span>
                  )}
                </p>
              </div>
            )}

            {invoice.status !== "void" && invoice.balanceDue > 0 && (
              <div id="record-payment" className="card scroll-mt-24 p-5">
                <p className="mb-3 text-sm font-semibold text-ink">Record a payment</p>
                <RecordPaymentForm
                  invoiceId={invoice.id}
                  balanceDue={invoice.balanceDue}
                  depositAmount={invoice.depositAmount}
                  amountPaid={invoice.amountPaid}
                  currency={cur}
                />
              </div>
            )}

            <div className="card p-5">
              <p className="mb-3 text-sm font-semibold text-ink">Timeline</p>
              <ol className="relative space-y-4 border-l-2 border-line pl-5">
                <TimelineItem done title="Created" when={fmtDate(invoice.createdAt)} />
                {invoice.status !== "draft" && (
                  <TimelineItem done title="Sent" when={invoice.sentAt ? fmtDate(invoice.sentAt) : undefined} />
                )}
                {[...payments]
                  .sort((a, b) => +new Date(a.paidAt) - +new Date(b.paidAt))
                  .map((p) => (
                    <TimelineItem
                      key={p.id}
                      done
                      tone="good"
                      title={`${formatMoney(p.amount, cur)} received`}
                      when={`${fmtDate(p.paidAt)} · ${METHOD_LABELS[p.method] ?? p.method}${p.reference ? ` · ${p.reference}` : ""}`}
                    />
                  ))}
                {invoice.status === "void" ? (
                  <TimelineItem done tone="none" title="Voided" />
                ) : invoice.balanceDue <= 0 && invoice.status !== "draft" ? (
                  <TimelineItem done tone="good" title="Paid in full" when={lastPayment ? fmtDate(lastPayment.paidAt) : undefined} />
                ) : (
                  <TimelineItem
                    title={invoice.status === "draft" ? "Not sent yet" : "Awaiting payment"}
                    when={dueLine ?? undefined}
                    tone={dayDiff != null && dayDiff < 0 ? "bad" : undefined}
                  />
                )}
              </ol>
            </div>

            <div className="card p-5">
              <p className="mb-3 text-sm font-semibold text-ink">Receipts</p>
              {payments.length === 0 ? (
                <p className="text-sm text-muted">No payments recorded yet.</p>
              ) : (
                <ul className="space-y-3">
                  {payments.map((p) => (
                    <li key={p.id} className="flex items-start justify-between gap-2 text-sm">
                      <div>
                        <Link href={`/d/${p.shareToken}`} target="_blank" className="font-medium text-ink hover:text-brand-700">
                          {p.number}
                        </Link>
                        <p className="text-xs text-muted">
                          {fmtDate(p.paidAt)} · {METHOD_LABELS[p.method] ?? p.method}
                          {p.reference ? ` · ${p.reference}` : ""} · <span className="capitalize">{p.kind}</span>
                        </p>
                      </div>
                      <div className="flex flex-col items-end">
                        <span className="tabular-nums font-medium text-ink">{formatMoney(p.amount, cur)}</span>
                        <form action={deletePaymentAction}>
                          <input type="hidden" name="id" value={p.id} />
                          <SubmitButton className="text-xs text-muted hover:text-red-600" pendingText="Removing…">remove</SubmitButton>
                        </form>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Phone: the one next step for this status, docked above the tab bar. */}
      {(() => {
        let primary: React.ReactNode = null;
        let secondary: React.ReactNode = null;
        const wa = (path: string, text: string, amount: number) => (
          <WhatsAppShareButton path={path} label={text} phone={client?.phone} amountText={formatMoney(amount, cur)} full text="WhatsApp" />
        );
        if (isQuote) {
          if (invoice.status !== "accepted") {
            primary = (
              <form action={convertQuotationAction} className="flex-1">
                <input type="hidden" name="id" value={invoice.id} />
                <SubmitButton className="btn-primary h-12 w-full rounded-xl text-base" pendingText="Converting…">Convert to invoice</SubmitButton>
              </form>
            );
          }
          secondary = wa(`/d/${invoice.shareToken}`, label, invoice.total);
        } else if (invoice.status === "draft") {
          primary = wa(`/d/${invoice.shareToken}`, label, invoice.total);
          secondary = (
            <form action={setInvoiceStatusAction} className="flex-1">
              <input type="hidden" name="id" value={invoice.id} />
              <input type="hidden" name="status" value="sent" />
              <SubmitButton className="btn-ghost h-12 w-full rounded-xl" pendingText="Marking…">Mark as sent</SubmitButton>
            </form>
          );
        } else if (open) {
          primary = (
            <a href="#record-payment" className="btn-primary h-12 flex-1 rounded-xl text-base">Record payment</a>
          );
          secondary = wa(`/d/${invoice.shareToken}`, label, invoice.balanceDue);
        } else if (invoice.balanceDue <= 0 && lastPayment && invoice.status !== "void") {
          primary = (
            <a href={`/d/${lastPayment.shareToken}`} target="_blank" rel="noreferrer" className="btn-primary h-12 flex-1 rounded-xl text-base">View receipt</a>
          );
          secondary = wa(`/d/${lastPayment.shareToken}`, `Receipt ${lastPayment.number}`, lastPayment.amount);
        }
        if (!primary && !secondary) return null;
        return (
          <>
            <div className="app-only h-16" aria-hidden />
            <div className="tp-dock app-only no-print items-stretch gap-2 [&>*]:flex-1">
              {secondary}
              {primary}
            </div>
          </>
        );
      })()}
    </div>
  );
}

function Row({
  label,
  value,
  strong,
  accent,
}: {
  label: string;
  value: string;
  strong?: boolean;
  accent?: boolean;
}) {
  return (
    <div className="flex items-center justify-between">
      <dt className={accent ? "font-medium text-brand-700" : "text-muted"}>{label}</dt>
      <dd
        className={`tabular-nums ${strong ? "text-base font-bold text-ink" : accent ? "font-bold text-brand-700" : "text-ink"}`}
      >
        {value}
      </dd>
    </div>
  );
}

function TimelineItem({
  title,
  when,
  done,
  tone,
}: {
  title: string;
  when?: string;
  done?: boolean;
  tone?: "good" | "bad" | "none";
}) {
  const dot =
    tone === "good"
      ? "bg-brand-600 border-brand-600"
      : tone === "bad"
        ? "bg-surface border-red-500"
        : tone === "none"
          ? "bg-slate-400 border-slate-400"
          : done
            ? "bg-ink border-ink"
            : "bg-surface border-muted";
  return (
    <li className="relative">
      <span aria-hidden className={`absolute -left-[27px] top-1 h-3 w-3 rounded-full border-2 ${dot}`} />
      <p className={`text-sm font-semibold ${tone === "bad" ? "tp-text-bad" : "text-ink"}`}>{title}</p>
      {when && <p className="text-xs text-muted">{when}</p>}
    </li>
  );
}
