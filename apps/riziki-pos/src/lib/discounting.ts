/**
 * Whether going below the floor needs the owner standing there.
 *
 * THE FLOOR IS NOT THE PRICE. A chemical's floor sits close to its cost, and
 * selling under it gives the shop's money away — so the till refuses it and
 * asks for the owner's PIN. That is right for a shop where the owner is in
 * the back office. It is wrong for one where he is out at a supplier all
 * morning and a wholesale customer is standing at the counter haggling over
 * a drum, because then the rule does not protect the margin, it loses the
 * sale — or worse, the price is agreed anyway and entered as something else.
 *
 * So it is the owner's decision whether the PIN is his decision. On by
 * default, which is today's behaviour and the safe end.
 *
 * WHAT THIS DOES NOT TOUCH, deliberately:
 *
 *   The ceiling. Selling ABOVE the most a thing may go for is not a discount
 *   somebody negotiated, it is a customer being overcharged, and the shop
 *   does not find out from the customer until it has lost them. That end
 *   always asks for the owner.
 *
 *   The record. Turning the PIN off does not turn off the ledger: every price
 *   below the floor is still written to the audit log with the product, the
 *   list price, what was charged and who charged it. The owner trades
 *   approving each one for reading them afterwards — which is a real trade,
 *   and he should know he is making it.
 *
 * Nothing here imports from `next/*`, so it can be unit-tested under Node.
 */

import { audit } from "./db.ts";
import { getSetting, setSetting } from "./users.ts";

const KEY = "discount_needs_pin";

/** True when a price under the floor must be authorised by the owner's PIN. */
export function discountNeedsPin(): boolean {
  return getSetting(KEY, "1") !== "0";
}

export function setDiscountNeedsPin(needed: boolean, userId: number): void {
  setSetting(KEY, needed ? "1" : "0", userId);
  audit(
    userId,
    "discount_pin_changed",
    "setting",
    null,
    needed
      ? "A price below the floor needs the owner's PIN again"
      : "A price below the floor no longer needs the owner's PIN — still recorded",
  );
}
