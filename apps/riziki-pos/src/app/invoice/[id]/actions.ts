"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { payInvoice, type PaymentMethod } from "@/lib/credit";
import { editInvoiceDetails } from "@/lib/invoice-edit";
import { recordReturn, type ReturnLineInput } from "@/lib/returns";
import { toCents } from "@/lib/units";

export interface PayState {
  error?: string;
}

/**
 * Take money against this invoice.
 *
 * `requireUser()` first, because a Server Action is reachable by a direct POST
 * and not only through the button we drew.
 */
export async function payInvoiceAction(_prev: PayState, formData: FormData): Promise<PayState> {
  const user = await requireUser();

  let paid = 0;
  let saleIdForRedirect = 0;

  try {
    const saleId = Number(formData.get("sale_id"));
    if (!Number.isInteger(saleId)) return { error: "Which invoice? Reload and try again." };

    const raw = String(formData.get("amount") ?? "").trim().replace(/,/g, "");
    const value = Number(raw);
    if (!raw || !Number.isFinite(value) || value <= 0) {
      return { error: "Enter the amount received." };
    }

    const method = String(formData.get("method") ?? "cash") as PaymentMethod;
    // Optional. The code helps reconcile later, but the money has already
    // changed hands — refusing to record it does not un-receive it.
    const code = String(formData.get("mpesa_code") ?? "").trim().toUpperCase();

    const res = payInvoice({
      saleId,
      amountCents: toCents(value),
      method,
      mpesaCode: method === "mpesa" && code ? code : null,
      userId: user.id,
    });

    // Every screen that shows this money: the bill, the customer, and the two
    // wholesale lists that total it.
    revalidatePath(`/invoice/${saleId}`);
    revalidatePath("/customers");
    revalidatePath("/wholesale");
    revalidatePath("/wholesale/invoices");
    revalidatePath("/wholesale/customers");

    paid = res.appliedCents;
    saleIdForRedirect = saleId;
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Something went wrong. Please try again." };
  }

  /*
    The confirmation is a redirect rather than a value handed back to the form,
    because paying a bill in full removes the form: `collecting` goes false and
    the panel unmounts, taking any message it was holding with it. Somebody who
    has just settled an invoice would see the panel silently vanish and have no
    idea whether the money landed.

    Redirecting re-renders the page with the new figures *and* a banner that
    does not depend on the form still being there. It also sits outside the
    try/catch on purpose: `redirect()` works by throwing, and the catch above
    would otherwise swallow it and report it as a failure.
  */
  redirect(`/invoice/${saleIdForRedirect}?paid=${paid}`);
}

export interface CorrectState {
  error?: string;
}

/**
 * Correct the details on an issued invoice.
 *
 * Only the customer and the note: what the invoice is WORTH is stock and cash
 * that already moved, and is corrected by voiding and reissuing. The database
 * enforces that line whatever this action tries — see `invoice-edit.ts`.
 *
 * `requireUser()` first, because a Server Action is reachable by a direct POST
 * and not only through the button we drew. Anyone signed in may correct an
 * invoice; the log is the control, and it is written inside the same
 * transaction as the change.
 */
export async function correctInvoiceAction(
  _prev: CorrectState,
  formData: FormData,
): Promise<CorrectState> {
  const user = await requireUser();

  const saleId = Number(formData.get("saleId"));
  if (!Number.isInteger(saleId) || saleId <= 0) return { error: "Which invoice?" };

  const raw = String(formData.get("customerId") ?? "");
  const customerId = raw === "" ? null : Number(raw);
  if (customerId !== null && !Number.isInteger(customerId)) {
    return { error: "That is not a customer." };
  }

  try {
    editInvoiceDetails(
      saleId,
      { customerId, note: String(formData.get("note") ?? "") },
      user.id,
    );
  } catch (err) {
    return { error: err instanceof Error ? err.message : "That correction did not save." };
  }

  // Outside the try, deliberately: redirect() reports itself by throwing, and
  // a catch above would swallow it and tell the counter the save failed when
  // it had in fact worked.
  revalidatePath(`/invoice/${saleId}`);
  redirect(`/invoice/${saleId}?corrected=1`);
}

export interface ReturnState {
  error?: string;
}

/**
 * Take goods back against this invoice.
 *
 * Every decision that matters is the counter's and arrives in the form: how
 * much of each line, whether each is fit to sell again, and whether the money
 * goes back or comes off the bill. This only unpacks it — `recordReturn` holds
 * the rules, and it refuses anything that would hand back more than went out.
 */
export async function recordReturnAction(
  _prev: ReturnState,
  formData: FormData,
): Promise<ReturnState> {
  const user = await requireUser();

  const saleId = Number(formData.get("saleId"));
  if (!Number.isInteger(saleId) || saleId <= 0) return { error: "Which invoice?" };

  /*
    One row per line of the invoice, and only the ones with a quantity typed
    in. A return of nothing is a mistake, not an empty return.
  */
  const lines: ReturnLineInput[] = [];
  for (const [key, value] of formData.entries()) {
    const m = /^qty:(\d+)$/.exec(key);
    if (!m) continue;
    const qty = Number(String(value).trim());
    if (!Number.isFinite(qty) || qty <= 0) continue;
    const saleLineId = Number(m[1]);
    /*
      The box asked either for containers or for weight, and said which in
      the hidden `per:` field beside it: the size of one container, or 0 when
      it asked for a weight. One multiplication covers both.

      The same field settles the container count on the record. Guessing it
      from the quantity would be wrong either way round — 1 kg is one tin of
      a kilo, or part of one drum, and only the form knows which it asked.
    */
    const per = Number(formData.get(`per:${saleLineId}`));
    const packed = Number.isFinite(per) && per > 0;
    const perMilli = packed ? per : 1000;
    lines.push({
      saleLineId,
      qtyMilli: Math.round(qty * perMilli),
      units: packed ? Math.round(qty) : 1,
      restock: formData.get(`fit:${saleLineId}`) === "1",
      condition: String(formData.get(`condition:${saleLineId}`) ?? ""),
    });
  }

  if (!lines.length) return { error: "Say how much of something came back." };

  const settle = formData.get("settle") === "credit" ? "credit" : "refund";

  try {
    recordReturn({
      saleId,
      reason: String(formData.get("reason") ?? ""),
      lines,
      settle,
      method: formData.get("method") === "mpesa" ? "mpesa" : "cash",
      userId: user.id,
    });
  } catch (err) {
    return { error: err instanceof Error ? err.message : "That return did not save." };
  }

  // Outside the try: redirect() reports itself by throwing, and the catch
  // above would otherwise call a successful return a failure.
  revalidatePath(`/invoice/${saleId}`);
  redirect(`/invoice/${saleId}?returned=1`);
}
