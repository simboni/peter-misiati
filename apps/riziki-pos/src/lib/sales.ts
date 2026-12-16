/**
 * Sales — the money path.
 *
 * Everything here is deliberately framework-free so it can be unit tested under
 * plain Node. The screens in `src/app/sell` and `src/app/sales` are thin: they
 * collect taps and hand a plain object to `recordSale`.
 *
 * Three decisions are worth explaining, because they shape the whole module:
 *
 *  1. A sale carries a `client_uuid` minted on the device. Recording the same
 *     uuid twice returns the sale already stored instead of charging the
 *     customer twice. That is what makes a retry over the shop's flaky Wi-Fi —
 *     and, later, an offline replay — safe.
 *
 *  2. `paid_cents` counts cash and M-Pesa only. A `credit` tender is money the
 *     shop has *not* received, so the debt is exactly `total_cents - paid_cents`
 *     and the debtors report needs no special cases.
 *
 *  3. Prices are snapshotted onto `sale_lines`. Nothing here ever re-joins
 *     `items` for a price, so tomorrow's price rise cannot rewrite today's till.
 */

import { all, get, run, tx, postMovement, stockOf, audit, type Item, type PriceBasis } from "./db.ts";
import { filledOf, takeFilled, openForLoose, returnFilled } from "./packing.ts";
import { allowanceOf, refusal, oversellPolicy, type OversellPolicy } from "./borrowing.ts";
import { verifyPin } from "./pin.ts";
import { discountNeedsPin } from "./discounting.ts";
import { ownerPinThrottle } from "./login-guard.ts";
import { findBundle } from "./bundles.ts";
import { mixFor, currentVersion } from "./production.ts";
import { formatKes, formatQty, MILLI } from "./units.ts";
import { rangeClause } from "./list-range.ts";
import type { DateRange } from "./reports.ts";

export type Tier = "retail" | "wholesale";
export type PayMethod = "cash" | "mpesa" | "credit";

export const SALES_PAGE_SIZE = 20;

// ------------------------------------------------------------------- errors

export type SaleErrorCode =
  | "bad_request"
  | "empty_cart"
  | "bad_units"
  | "bad_qty"
  | "not_enough_stock"
  | "bad_price"
  | "unknown_item"
  | "below_floor"
  | "above_ceiling"
  | "bad_amount"
  | "mpesa_code_required"
  | "mpesa_code_reused"
  | "credit_needs_customer"
  | "customer_required"
  | "overpaid"
  | "not_found"
  | "already_voided"
  | "reason_required";

/**
 * A refusal the counter can act on, as opposed to a bug. The screens switch on
 * `code`; the message is already phrased for the person holding the phone.
 */
export class SaleError extends Error {
  readonly code: SaleErrorCode;
  constructor(code: SaleErrorCode, message: string) {
    super(message);
    this.name = "SaleError";
    this.code = code;
  }
}

// ------------------------------------------------------- pure price maths

export interface PricedItem {
  price_cents: number;
  floor_cents: number;
  ceiling_cents: number;
}

/**
 * What the shop is asking for one unit.
 *
 * One price, not a retail one and a wholesale one. The tier switch it replaces
 * could not express the answer to the commonest question at this counter — a
 * walk-in buying forty kilos is neither tier, they are a number in between — so
 * the shop asks one price and argues inside a band. See `priceBandCheck`.
 *
 * For a `price_basis = 'unit'` item this is the rate per kilogram or litre, not
 * the price of anything you can pick up; `amountFor` turns it into money.
 */
export function priceOf(item: Pick<PricedItem, "price_cents">): number {
  return item.price_cents;
}

/** Why a price was refused, or null when it is inside the band. */
export type BandBreach = "below_floor" | "above_ceiling" | null;

/**
 * Is this price one an attendant may agree on their own?
 *
 * Both ends need the owner, and for the same reason rather than two: a price is
 * the one thing at this counter that is neither counted nor weighed, so the
 * owner sets the range it may move in and anything outside it is his decision,
 * not a judgement call made with a customer waiting. Under the floor gives the
 * shop's money away; over the ceiling gives its reputation away, and the second
 * is the one nobody notices until the customer does.
 *
 * A zero floor or ceiling means "not set" — no limit at that end.
 */
export function priceBandCheck(item: PricedItem, priceCents: number): BandBreach {
  if (item.floor_cents > 0 && priceCents < item.floor_cents) return "below_floor";
  if (item.ceiling_cents > 0 && priceCents > item.ceiling_cents) return "above_ceiling";
  return null;
}

/**
 * What a quantity of a weighed item costs: `rate` per canonical unit, for
 * `qtyMilli` thousandths of it.
 *
 * The rounding happens once, here, on the whole line. Rounding per gram would
 * put a shilling of error into every kilogram — 50 KES/kg is 0.05 cents a gram,
 * which is not a number of cents at all — so the multiplication is done in full
 * and only the answer is rounded. Half a kilo at 50 is exactly 25.00, ten kilos
 * exactly 500.00, and 250 g of something priced at 133/kg is 33.25 rather than
 * 33.00 or 34.00.
 */
export function amountFor(rateCents: number, qtyMilli: number): number {
  if (!Number.isInteger(rateCents) || rateCents < 0) {
    throw new SaleError("bad_price", "A rate must be a whole number of cents.");
  }
  if (!Number.isInteger(qtyMilli) || qtyMilli <= 0) {
    throw new SaleError("bad_qty", "A quantity must be more than zero.");
  }
  return Math.round((rateCents * qtyMilli) / MILLI);
}

/**
 * A line as anything that needs to price it sees it: how many, how much, and
 * which of the two shapes it is.
 *
 * Deliberately the column names rather than camelCase — every caller reads
 * these straight off a `sale_lines` or `quote_lines` row, and translating on
 * the way in is one more place for the two shapes to be confused.
 */
export interface PricedLine {
  units: number;
  qty_milli: number;
  /** > 0 means the line is a quantity at a rate; 0 means whole units. */
  rate_cents: number;
}

/**
 * What a line would come to at some price — the charged one, or the one the
 * shop was asking.
 *
 * One function for both shapes and both prices, because a discount is the
 * difference between two runs of the same arithmetic. Doing it two ways would
 * eventually produce a "discount" that was really a rounding disagreement.
 */
export function amountAt(line: PricedLine, priceCents: number): number {
  if (priceCents <= 0) return 0;
  return line.rate_cents > 0
    ? Math.round((priceCents * line.qty_milli) / MILLI)
    : priceCents * line.units;
}

/**
 * What the customer was let off, in cents.
 *
 * Zero when no asking price was recorded — every line written before the shop
 * started keeping one. Zero, too, when the line was sold at or above list: a
 * negative discount is not a thing anybody wants totalled into a report, and a
 * price ABOVE the asking price is not a discount by any reading.
 */
export function lineDiscountCents(
  line: PricedLine & { list_price_cents: number; line_total_cents: number },
): number {
  if (line.list_price_cents <= 0) return 0;
  return Math.max(0, amountAt(line, line.list_price_cents) - line.line_total_cents);
}

export interface CartLine {
  /** Per whole unit, or — when `basis` is 'unit' — per kilogram / litre. */
  unitPriceCents: number;
  units: number;
  /** Defaults to 'pack'. See the `items` table in schema.sql. */
  basis?: PriceBasis;
  /** Required when `basis` is 'unit': how much substance the customer asked for. */
  qtyMilli?: number;
}

/** What one line comes to, in integer cents, whichever way it is priced. */
export function lineTotal(line: CartLine): number {
  if (line.basis === "unit") {
    return amountFor(line.unitPriceCents, line.qtyMilli ?? 0);
  }
  if (!Number.isInteger(line.units) || line.units <= 0) {
    throw new SaleError("bad_units", "A line must have a whole number of units.");
  }
  if (!Number.isInteger(line.unitPriceCents) || line.unitPriceCents < 0) {
    throw new SaleError("bad_price", "A price must be a whole number of cents.");
  }
  return line.unitPriceCents * line.units;
}

/** The order total is the sum of its lines. Nothing else is ever the total. */
export function cartTotal(lines: readonly CartLine[]): number {
  return lines.reduce((sum, line) => sum + lineTotal(line), 0);
}

// --------------------------------------------------------------- recording

export interface SaleLineInput {
  /**
   * Omitted only for a recipe bundle, which is a mixed product and therefore
   * not a row on any shelf. Everything else is an item.
   */
  itemId?: number;
  /** Whole units. Ignored for a weighed item, where the quantity is the price. */
  units: number;
  /**
   * Snapshotted as-is. May be below the list price after haggling.
   * For a weighed item this is the rate per kilogram / litre.
   */
  unitPriceCents: number;
  /**
   * How much substance, in milli. Required for a weighed item; ignored for
   * anything sold whole, where the quantity follows from the pack size.
   */
  qtyMilli?: number;
  /**
   * Which formula this line was billed out of, when the counter turned a recipe
   * into its ingredients. Recorded so the shop can see what the mixes cost —
   * it does not change how the line is priced.
   */
  formulaVersionId?: number | null;
  /**
   * The bundle the customer bought, when they bought a size rather than a
   * weight. The size and the asking price are read from the database, never
   * from here: the counter may argue the price down, but it cannot invent what
   * a 20 kg bundle holds.
   */
  bundleId?: number | null;
}

export interface TenderInput {
  method: PayMethod;
  amountCents: number;
  mpesaCode?: string | null;
}

export interface RecordSaleInput {
  /** Minted on the device with crypto.randomUUID(). Replay-safe. */
  clientUuid: string;
  userId: number;
  tier: Tier;
  lines: SaleLineInput[];
  tenders: TenderInput[];
  customerId?: number | null;
  note?: string;
  /** The owner who authorised any below-floor line price. */
  floorOverrideBy?: number | null;
}

export interface RecordSaleResult {
  saleId: number;
  totalCents: number;
  paidCents: number;
  outstandingCents: number;
  /** True when this uuid had already been recorded and nothing new was written. */
  duplicate: boolean;
}

interface ResolvedLine {
  /**
   * Null on the priced line of a recipe bundle: "Carwash Shampoo — 5 L bundle"
   * is not a thing on a shelf, so it has no item, moves no stock of its own,
   * and carries no band. The ingredient lines beneath it do all three.
   */
  item: Item | null;
  units: number;
  unitPriceCents: number;
  qtyMilli: number;
  /** Per canonical unit on a weighed line; 0 on anything sold whole. */
  rateCents: number;
  lineTotalCents: number;
  listPriceCents: number;
  costCents: number;
  formulaVersionId: number | null;
  bundleId: number | null;
  /** What goes on the receipt: "Ungerol — 20 kg bundle". */
  nameSnapshot: string;
}

export function recordSale(input: RecordSaleInput): RecordSaleResult {
  const clientUuid = (input.clientUuid ?? "").trim();
  if (!clientUuid) throw new SaleError("bad_request", "This sale has no device reference.");
  if (!input.lines.length) throw new SaleError("empty_cart", "Add an item before taking payment.");

  return tx(() => {
    // Idempotency first: BEGIN IMMEDIATE already holds the write lock, so this
    // lookup cannot race another device replaying the same sale.
    const existing = get<{ id: number; total_cents: number; paid_cents: number }>(
      `SELECT id, total_cents, paid_cents FROM sales WHERE client_uuid = ?`,
      clientUuid,
    );
    if (existing) {
      return {
        saleId: existing.id,
        totalCents: existing.total_cents,
        paidCents: existing.paid_cents,
        outstandingCents: existing.total_cents - existing.paid_cents,
        duplicate: true,
      };
    }

    const lines = resolveLines(input);
    const totalCents = lines.reduce((sum, l) => sum + l.lineTotalCents, 0);

    const tenders = normaliseTenders(input.tenders);
    const tenderedCents = tenders.reduce((s, t) => s + t.amountCents, 0);
    if (tenderedCents > totalCents) {
      throw new SaleError(
        "overpaid",
        `Payments come to ${formatKes(tenderedCents)} but the sale is ${formatKes(totalCents)}.`,
      );
    }

    const customerId = input.customerId ?? null;
    if (tenders.some((t) => t.method === "credit") && !customerId) {
      throw new SaleError("credit_needs_customer", "Choose the customer taking this on credit.");
    }

    // Cash and M-Pesa are money in hand. Credit is not — so it never counts here.
    const paidCents = tenders
      .filter((t) => t.method !== "credit")
      .reduce((s, t) => s + t.amountCents, 0);
    const outstandingCents = totalCents - paidCents;
    if (outstandingCents > 0 && !customerId) {
      throw new SaleError(
        "customer_required",
        `${formatKes(outstandingCents)} is unpaid — choose the customer who owes it.`,
      );
    }

    const { lastInsertRowid: saleId } = run(
      `INSERT INTO sales (client_uuid, user_id, customer_id, tier, total_cents, paid_cents, note)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      clientUuid,
      input.userId,
      customerId,
      input.tier,
      totalCents,
      paidCents,
      input.note ?? "",
    );

    for (const l of lines) {
      run(
        `INSERT INTO sale_lines (sale_id, item_id, name_snapshot, units, qty_milli,
                                 unit_price_cents, line_total_cents, rate_cents,
                                 list_price_cents, cost_cents,
                                 is_kit, formula_version_id, bundle_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        saleId,
        l.item?.id ?? null,
        l.nameSnapshot,
        l.units,
        l.qtyMilli,
        l.unitPriceCents,
        l.lineTotalCents,
        l.rateCents,
        // What the shop was asking, in the same terms as the price charged.
        // Snapshotted rather than re-derived at read time: the shelf price
        // moves weekly, and a receipt that recalculated the discount against
        // today's price would tell a customer they saved a figure nobody ever
        // quoted them.
        l.listPriceCents,
        l.costCents,
        l.formulaVersionId ? 1 : 0,
        l.formulaVersionId,
        l.bundleId,
      );

      // Every sale moves stock now. It used to move only for packs and finished
      // goods, because a drum was something you repacked rather than sold — and
      // the day the drum itself became sellable, that exemption would have been
      // a shop selling chemicals whose stock never went down.
      //
      // Racing devices may both sell the last bottle. The customer is already
      // holding it, so the sale is allowed through — but the ledger records the
      // move either way, which is what turns a phantom into a visible negative.
      // The priced line of a recipe bundle has no item: it is the mixed
      // product, and what leaves the store is the ingredients on the lines
      // beneath it. Nothing to move, nothing to hold to a band.
      if (!l.item) continue;

      postMovement({
        itemId: l.item.id,
        deltaMilli: -l.qtyMilli,
        reason: "sale",
        refType: "sale",
        refId: saleId,
        userId: input.userId,
        /*
          SAY HOW MANY, AND HOW BIG EACH ONE WAS.

          Several units on one receipt come off as ONE movement: two 23 kg
          jerricans is a single row reading 46 kg. That is right — the ledger
          records what left the store, not how many times the button was
          pressed — but it was read as one jerrican, and reported as the
          system capturing two orders and only deducting one.

          It said "2 × jerrican", which does not say how big a jerrican is,
          so the row could not be checked against the receipt without doing
          the division. It now says "2 × 23 kg jerrican", and the 46 kg
          beside it is visibly two of them.
        */
        note: l.rateCents
          ? formatQty(l.qtyMilli, l.item.canonical_unit)
          : `${l.units} × ${formatQty(Math.round(l.qtyMilli / Math.max(1, l.units)), l.item.canonical_unit)} ${l.item.unit_label}`,
      });

      /*
        And the containers, for a thing that is poured in advance.

        Inside the same transaction as the movement above, deliberately: the
        kilogrammes and the jerricans must leave together or neither leaves, or
        a crash between the two would sell a jerrican that is still counted as
        standing on the shelf.

        A sold container comes off the tally. A LOOSE sale off a shelf that is
        all in jerricans opens one instead — which is what the attendant is
        physically doing while the customer waits, so the tally follows the act
        rather than forbidding it.
      */
      if ((l.item as Item & { packed?: number }).packed === 1) {
        if (l.bundleId != null) {
          /*
            Only what was actually standing there comes off the tally.

            A sale may go past zero — the jerricans beyond what the shelf held
            were fetched from next door, already filled, and were never on this
            shop's count. Taking them off it anyway would put the container
            tally below nothing, which is a number with no meaning: the debt is
            already recorded, in kilogrammes, by the stock going negative.
          */
          const standing = filledOf(l.item.id, l.bundleId);
          const off = Math.min(l.units, standing);
          if (off > 0) takeFilled(l.item.id, l.bundleId, off, input.userId, Number(saleId));
        } else {
          openForLoose(l.item.id, l.qtyMilli, input.userId, Number(saleId));
        }
      }

      // Compare like with like: on a weighed line the haggling happened over
      // the rate per kilogram, not over the amount the scoop came to.
      const charged = l.rateCents || l.unitPriceCents;
      if (charged !== l.listPriceCents) {
        const breach = priceBandCheck(l.item, charged);
        const per = l.rateCents ? `/${l.item.canonical_unit}` : "";
        // The two ends are logged apart on purpose. An owner reading this back
        // is asking one of two different questions — who has been giving the
        // stock away, or who has been overcharging at the counter — and one
        // action covering both would answer neither without reading every line.
        audit(
          input.userId,
          breach === "below_floor"
            ? "price_override_below_floor"
            : breach === "above_ceiling"
              ? "price_override_above_ceiling"
              : charged < l.listPriceCents
                ? "price_discount"
                : "price_uplift",
          "sale_line",
          saleId,
          `${l.item.name}: ${formatKes(l.listPriceCents)}${per} → ${formatKes(charged)}${per}` +
            (breach
              ? ` (${breach === "below_floor" ? "below the floor" : "above the ceiling"}, ` +
                (input.floorOverrideBy
                  ? `authorised by user ${input.floorOverrideBy})`
                  : // The PIN is switched off for discounts. The line is still
                    // written — that is the whole trade the owner made — and it
                    // must not read as though somebody approved it.
                    `no PIN required, the shop has discounts open)`)
              : ""),
        );
      }
    }

    // The total must equal the sum of what was actually written, not the sum we
    // hoped to write. A mismatch rolls the whole sale back.
    const stored = get<{ sum: number }>(
      `SELECT COALESCE(SUM(line_total_cents), 0) AS sum FROM sale_lines WHERE sale_id = ?`,
      saleId,
    );
    if ((stored?.sum ?? -1) !== totalCents) {
      throw new Error("sale total does not equal the sum of its lines");
    }

    for (const t of tenders) {
      insertPayment(saleId, t, input.userId);
    }

    return { saleId, totalCents, paidCents, outstandingCents, duplicate: false };
  });
}


/**
 * One recipe bundle, expanded into the rows that record it.
 *
 * The priced row is the product the customer bought. The rows under it are the
 * chemicals that went into it — quantities only, no money — and they are what
 * actually move stock.
 *
 * Every ingredient must be a real, stocked item. A recipe with something
 * unlisted in it cannot be sold this way, because the sale would take money for
 * a mix the store cannot account for having made.
 */
function resolveFormulaBundle(
  line: SaleLineInput,
  input: RecordSaleInput,
  claimed: Map<number, number>,
  policy: OversellPolicy,
): ResolvedLine[] {
  const bundle = findBundle(line.bundleId!);
  if (!bundle || !bundle.active || bundle.formulaId == null) {
    throw new SaleError("unknown_item", "That size is no longer sold.");
  }
  if (!Number.isInteger(line.units) || line.units <= 0) {
    throw new SaleError("bad_units", "How many of them?");
  }
  if (!Number.isInteger(line.unitPriceCents) || line.unitPriceCents < 0) {
    throw new SaleError("bad_price", "That price is not a valid amount.");
  }
  if (
    bundle.floorCents > 0 &&
    line.unitPriceCents < bundle.floorCents &&
    !input.floorOverrideBy &&
    discountNeedsPin()
  ) {
    throw new SaleError(
      "below_floor",
      `That is below the least it may go for (${formatKes(bundle.floorCents)}). ` +
        `The owner must approve it.`,
    );
  }

  const version = currentVersion(bundle.formulaId);
  if (!version) throw new SaleError("unknown_item", "That recipe has no current version.");

  const madeMilli = bundle.sizeMilli * line.units;
  const mix = mixFor(version.id, madeMilli);

  for (const ing of mix.ingredients) {
    if (ing.itemId == null) {
      throw new SaleError(
        "unknown_item",
        `${mix.formulaName} cannot be mixed: ${ing.chemicalName} is not on the price list.`,
      );
    }
  }

  /*
    The batch's own unit, not the first ingredient's.

    Borrowing the first ingredient's unit produced "Carwash Shampoo — 5 kg
    bundle" whenever a recipe happened to start with a powder. Hardcoding
    litres instead was right until a recipe could be weighed: a diluted
    hypochlorite made and sold by the kilogram would have read as litres.
  */
  const label = `${mix.formulaName} — ${formatQty(bundle.sizeMilli, mix.unit)} bundle`;

  const parent: ResolvedLine = {
    item: null,
    units: line.units,
    rateCents: 0,
    unitPriceCents: line.unitPriceCents,
    qtyMilli: madeMilli,
    lineTotalCents: line.unitPriceCents * line.units,
    listPriceCents: bundle.priceCents,
    // The ingredients carry the cost. Counting it here as well would double it
    // and halve the profit this sale appears to have made.
    costCents: 0,
    formulaVersionId: version.id,
    bundleId: bundle.id,
    nameSnapshot: label,
  };

  const parts = mix.ingredients.map<ResolvedLine>((ing) => {
    const item = get<Item>(`SELECT * FROM items WHERE id = ? AND active = 1`, ing.itemId!);
    if (!item) throw new SaleError("unknown_item", `${ing.chemicalName} is no longer on sale.`);

    const taken = (claimed.get(item.id) ?? 0) + ing.qtyMilli;
    const allow = allowanceOf(item, policy);
    if (taken > stockOf(item.id) + allow) {
      throw new SaleError(
        "not_enough_stock",
        `${mix.formulaName} needs ${formatQty(ing.qtyMilli, item.canonical_unit)} of ` +
          `${ing.chemicalName}, and there is not that much left` +
          (allow > 0 ? ` even counting what may be fetched next door` : "") +
          `. If there is more in the store than the book says, do a stock take first.`,
      );
    }
    claimed.set(item.id, taken);

    return {
      item,
      // One scoop of it, like any weighed line.
      units: 1,
      // Zero, not the shelf rate: this row is an amount, not a charge. Leaving
      // the rate on would make the receipt read as if each chemical had been
      // billed, and the totals would then disagree with the price agreed.
      rateCents: 0,
      unitPriceCents: 0,
      qtyMilli: ing.qtyMilli,
      lineTotalCents: 0,
      listPriceCents: 0,
      costCents: Math.round((item.cost_cents * ing.qtyMilli) / MILLI),
      formulaVersionId: version.id,
      bundleId: null,
      nameSnapshot: ing.chemicalName,
    };
  });

  return [parent, ...parts];
}

function resolveLines(input: RecordSaleInput): ResolvedLine[] {
  /*
    Weighed lines are checked against stock; whole ones are not.

    A bottle can be in the customer's hand while the ledger still thinks it is
    on the shelf, so refusing that sale would be the shop arguing with reality.
    A quantity poured out of a drum is the opposite: nobody can decant 300 kg
    from a drum holding 90, so a quantity past the ledger is a typed digit, not
    a delivery — and letting it through would put the mistake into the day's
    takings AND the stock count at once.

    Counted per chemical, not per line, because a mix bills several ingredients
    at once and two lines can reach for the same drum.
  */
  const claimed = new Map<number, number>();
  /*
    And the same tally in containers, for the things that are poured in advance.

    Kept beside `claimed` rather than derived from it: two 5 kg jerricans and
    10 kg loose are the same ten kilogrammes but a different question, and only
    one of them is answered by counting what is standing on the shelf.
  */
  const claimedFilled = new Map<number, number>();
  /*
    The shop's rule on selling past zero, read once for the whole bill.

    Once, deliberately: a rule that changed halfway down a bill would refuse the
    second line for a reason the first one was allowed for.
  */
  const policy = oversellPolicy();

  return input.lines.flatMap((line) => {
    /*
      A recipe bundle: one price, and the ingredients underneath it.

      "Carwash Shampoo — 5 L" is a mixed product. It is not on any shelf, so it
      has no item and no stock of its own — what leaves the store is the
      chemicals it is mixed from. So this becomes several rows:

        the priced line   the bundle, at the bundle's price, no item, no stock
        one per ingredient  the quantity used, at NO price, moving the stock

      The ingredients carry no money on purpose. The customer agreed a price
      for the product, not for a list of chemicals, and putting a figure beside
      each one would invite an argument about a number nobody quoted. They
      carry their COST, which is what keeps the profit on this sale honest.
    */
    if (line.bundleId != null && line.itemId == null) {
      return resolveFormulaBundle(line, input, claimed, policy);
    }

    const item = get<Item>(`SELECT * FROM items WHERE id = ? AND active = 1`, line.itemId);
    if (!item) throw new SaleError("unknown_item", "That item is no longer on sale.");
    if (!item.sellable) throw new SaleError("unknown_item", `${item.name} is not sold over the counter.`);

    if (!Number.isInteger(line.unitPriceCents) || line.unitPriceCents < 0) {
      throw new SaleError("bad_price", `The price for ${item.name} is not a valid amount.`);
    }

    /*
      A bundle: a size of this item, at a price of its own.

      Everything about it is read from the database. The counter sends which
      bundle and how many; the size and the asking price come from here, so a
      tampered payload cannot invent a 20 kg bundle that holds 200 kg or claim
      the shop was asking less than it was.

      Its band is its OWN floor, not the item's. A bundle is already a bulk rate
      — a 20 kg at KES 440 the kilogram sits well under a per-kilogram floor of
      KES 480, and checking it against that would refuse every bundle the shop
      sells while an attendant stood there with a customer.

      The stock is the parent's, and checked like a weighed line, because the
      kilograms come out of the same drum whether they leave loose or in a
      jerrican.
    */
    if (line.bundleId != null) {
      const bundle = findBundle(line.bundleId);
      if (!bundle || !bundle.active || bundle.itemId !== item.id) {
        throw new SaleError("unknown_item", `That size of ${item.name} is no longer sold.`);
      }
      if (!Number.isInteger(line.units) || line.units <= 0) {
        throw new SaleError("bad_units", `How many ${formatQty(bundle.sizeMilli, item.canonical_unit)} of ${item.name}?`);
      }

      if (
        bundle.floorCents > 0 &&
        line.unitPriceCents < bundle.floorCents &&
        !input.floorOverrideBy &&
        discountNeedsPin()
      ) {
        throw new SaleError(
          "below_floor",
          `${item.name} ${formatQty(bundle.sizeMilli, item.canonical_unit)} at ` +
            `${formatKes(line.unitPriceCents)} is below the least it may go for ` +
            `(${formatKes(bundle.floorCents)}). The owner must approve it.`,
        );
      }

      const qtyMilli = bundle.sizeMilli * line.units;

      /*
        For a thing that is poured in advance, "is there enough?" is a count of
        jerricans, not a weight. Twelve kilogrammes on the shelf is not a 23 kg
        jerrican, and a counter that sold one because the weight allowed it
        would be promising a container nobody has filled.

        Only for items the owner has said are pre-filled. Ungerol is sold by the
        20 kg and weighed out of the drum every time; asking how many 20 kg
        jerricans are standing filled would refuse a sale this shop makes daily.
      */
      if ((item as Item & { packed?: number }).packed === 1) {
        const wantUnits = (claimedFilled.get(bundle.id) ?? 0) + line.units;
        const filled = filledOf(item.id, bundle.id);
        /*
          A jerrican can be fetched from next door too. The allowance is a
          weight, so it buys whole containers of this size and no fraction of
          one — half a borrowed jerrican is not a thing anybody carries.
        */
        const allowance = allowanceOf(item, policy);
        const borrowable = bundle.sizeMilli > 0 ? Math.floor(allowance / bundle.sizeMilli) : 0;
        if (wantUnits > filled + borrowable) {
          /*
            SAY WHICH LIMIT IT IS, BECAUSE THEY LOOK THE SAME AND ARE NOT.

            Whole containers only means a limit SMALLER than one container
            buys none of it: a 50 kg allowance against a 170 kg drum is
            floor(0.29) = 0, so that drum can never be fetched while the
            shop's limit is under 170. Twenty-kilogramme containers divide
            fine and nobody notices; the big drum simply refuses.

            The shop reported exactly that — borrowing working for one
            product and not for Ungerol — and the message was no help,
            because it talked about how many were standing filled when the
            thing in the way was the allowance. The two now read differently:
            one says fill more, the other says raise the limit.
          */
          const blockedByAllowance = borrowable === 0 && allowance > 0 && allowance < bundle.sizeMilli;
          throw new SaleError(
            "not_enough_stock",
            blockedByAllowance
              ? `${item.name} has none of the ${formatQty(bundle.sizeMilli, item.canonical_unit)} ` +
                `standing filled, and the shop only allows ${formatQty(allowance, item.canonical_unit)} ` +
                `past zero — less than one of them. Raise the limit under Users & settings, ` +
                `or fill one from the drum, or sell it loose.`
              : `There ${filled === 1 ? "is" : "are"} ${filled} × ` +
                `${formatQty(bundle.sizeMilli, item.canonical_unit)} of ${item.name} filled` +
                (borrowable > 0 ? `, and room to fetch ${borrowable} more` : "") +
                `, and this sale asks for ${wantUnits}. Fill more from the drum, or sell it loose.`,
          );
        }
        claimedFilled.set(bundle.id, wantUnits);
      }

      const taken = (claimed.get(item.id) ?? 0) + qtyMilli;
      const onHand = stockOf(item.id);
      const no = refusal(item.name, item.canonical_unit, onHand, allowanceOf(item, policy), taken);
      if (no) throw new SaleError("not_enough_stock", no);
      claimed.set(item.id, taken);

      return {
        item,
        // Whole bundles, priced whole — the same shape a jerrican has.
        units: line.units,
        rateCents: 0,
        unitPriceCents: line.unitPriceCents,
        qtyMilli,
        lineTotalCents: line.unitPriceCents * line.units,
        // What the shop was asking for this size, so a haggled bundle still
        // shows what was given away.
        listPriceCents: bundle.priceCents,
        costCents: Math.round((item.cost_cents * qtyMilli) / MILLI),
        formulaVersionId: line.formulaVersionId ?? null,
        bundleId: bundle.id,
        nameSnapshot: `${item.name} — ${formatQty(bundle.sizeMilli, item.canonical_unit)} bundle`,
      };
    }

    /*
      The band, checked at both ends.

      Neither limit is ever sent to the counter — a chemical's floor sits close
      to its cost price, and staff must not see cost. The price is offered, the
      server refuses it, and only then is the owner's PIN asked for.

      `floorOverrideBy` authorises either end. One PIN means one thing: the owner
      is standing here and approves this price. Splitting it into two would be
      two ways of saying the same sentence.
    */
    const breach = priceBandCheck(item, line.unitPriceCents);
    /*
      The two ends are no longer the same question.

      Below the floor is a discount somebody negotiated, and whether that
      needs the owner is now the owner's own setting — see `discounting.ts`.
      Above the ceiling is a customer being overcharged, which no setting
      switches off, because the shop does not hear about that one until it
      has already lost them.
    */
    const needsOwner = breach === "below_floor" ? discountNeedsPin() : breach !== null;
    if (breach && needsOwner && !input.floorOverrideBy) {
      throw new SaleError(
        breach,
        breach === "below_floor"
          ? `${item.name} at ${formatKes(line.unitPriceCents)} is below the least it may go for ` +
            `(${formatKes(item.floor_cents)}). The owner must approve it.`
          : `${item.name} at ${formatKes(line.unitPriceCents)} is above the most it may go for ` +
            `(${formatKes(item.ceiling_cents)}). The owner must approve it.`,
      );
    }

    const listPriceCents = priceOf(item);
    const formulaVersionId = line.formulaVersionId ?? null;

    if (item.price_basis === "unit") {
      const qtyMilli = line.qtyMilli ?? 0;
      if (!Number.isInteger(qtyMilli) || qtyMilli <= 0) {
        throw new SaleError("bad_qty", `How much ${item.name}?`);
      }

      const taken = (claimed.get(item.id) ?? 0) + qtyMilli;
      const onHand = stockOf(item.id);
      const no = refusal(item.name, item.canonical_unit, onHand, allowanceOf(item, policy), taken);
      if (no) throw new SaleError("not_enough_stock", no);
      claimed.set(item.id, taken);

      return {
        item,
        // One scoop, not a count. See the sale_lines comment in schema.sql.
        units: 1,
        rateCents: line.unitPriceCents,
        unitPriceCents: amountFor(line.unitPriceCents, qtyMilli),
        qtyMilli,
        lineTotalCents: amountFor(line.unitPriceCents, qtyMilli),
        listPriceCents,
        costCents: Math.round((item.cost_cents * qtyMilli) / MILLI),
        formulaVersionId,
        bundleId: null,
        nameSnapshot: item.name,
      };
    }

    if (!Number.isInteger(line.units) || line.units <= 0) {
      throw new SaleError("bad_units", `How many ${item.unit_label}s of ${item.name}?`);
    }

    /*
      SOMETHING SOLD WHOLE IS STILL SOMETHING ON A SHELF.

      This branch had no stock check at all. Everything weighed out of a drum
      was gated above, and everything sold as a sealed container walked
      straight past — so the shop's own rule under Settings held for half the
      catalogue and was silently ignored for the other half. Set to "refuse
      it", the till refused a scoop of Ungerol and sold five bags of salt off
      a shelf holding two, which is how this was reported: the switch does not
      work.

      The same three lines as the weighed branch, against the same allowance,
      so one rule now covers the whole catalogue. `claimed` carries the running
      total across lines, because two lines of the same bag on one receipt are
      two bites out of one shelf.
    */
    const qtyMilli = item.size_milli * line.units;
    const takenPacked = (claimed.get(item.id) ?? 0) + qtyMilli;
    const noPacked = refusal(
      item.name,
      item.canonical_unit,
      stockOf(item.id),
      allowanceOf(item, policy),
      takenPacked,
    );
    if (noPacked) throw new SaleError("not_enough_stock", noPacked);
    claimed.set(item.id, takenPacked);

    return {
      item,
      units: line.units,
      rateCents: 0,
      unitPriceCents: line.unitPriceCents,
      qtyMilli,
      lineTotalCents: line.unitPriceCents * line.units,
      listPriceCents,
      costCents: Math.round((item.cost_cents * qtyMilli) / MILLI),
      formulaVersionId,
      bundleId: null,
      nameSnapshot: item.name,
    };
  });
}

interface NormalTender {
  method: PayMethod;
  amountCents: number;
  mpesaCode: string | null;
}

function normaliseTenders(tenders: readonly TenderInput[]): NormalTender[] {
  const seen = new Set<string>();

  return tenders.map((t) => {
    if (!Number.isInteger(t.amountCents) || t.amountCents <= 0) {
      throw new SaleError("bad_amount", "Enter how much is being paid.");
    }
    if (t.method !== "cash" && t.method !== "mpesa" && t.method !== "credit") {
      throw new SaleError("bad_request", "Unknown payment method.");
    }

    let mpesaCode: string | null = null;
    if (t.method === "mpesa") {
      /*
        The code is wanted, not demanded.

        Insisting on it stopped sales: the SMS arrives late, or on the customer's
        phone, or the attendant is looking at a Till confirmation on a screen
        across the counter — and none of that is a reason the shop should be
        unable to record money it has been paid. An unreferenced M-Pesa payment
        is a reconciliation chore; a sale that could not be entered is a hole in
        the day's takings and in the stock count both.

        When a code is given it is still upper-cased and still unique, so the
        protection that matters — one SMS cannot pay two bills — is unchanged.
      */
      mpesaCode = (t.mpesaCode ?? "").trim().toUpperCase() || null;
      if (mpesaCode && seen.has(mpesaCode)) {
        throw new SaleError("mpesa_code_reused", "That M-Pesa code has already been used.");
      }
      if (mpesaCode) seen.add(mpesaCode);
    }

    return { method: t.method, amountCents: t.amountCents, mpesaCode };
  });
}

function insertPayment(saleId: number, t: NormalTender, userId: number): void {
  if (t.mpesaCode) {
    // Checked here for a clean message; the unique index below is what actually
    // guarantees it, including against another device writing at the same time.
    const clash = get<{ id: number }>(`SELECT id FROM payments WHERE mpesa_code = ?`, t.mpesaCode);
    if (clash) throw new SaleError("mpesa_code_reused", "That M-Pesa code has already been used.");
  }

  try {
    run(
      `INSERT INTO payments (sale_id, method, amount_cents, mpesa_code, user_id)
       VALUES (?, ?, ?, ?, ?)`,
      saleId,
      t.method,
      t.amountCents,
      t.mpesaCode,
      userId,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/UNIQUE constraint failed/i.test(message) && /mpesa/i.test(message)) {
      throw new SaleError("mpesa_code_reused", "That M-Pesa code has already been used.");
    }
    throw err;
  }
}

// ------------------------------------------------------------------- voids

/**
 * Void a sale. The row stays; only its status changes, and the stock it took is
 * handed back by reversing the very movements the sale posted — not by
 * recomputing them, so a later price or pack-size change cannot skew the return.
 */
export function voidSale(saleId: number, userId: number, reason: string): void {
  const why = (reason ?? "").trim();
  if (!why) throw new SaleError("reason_required", "Say why this sale is being voided.");

  tx(() => {
    const sale = get<{ id: number; status: string; total_cents: number }>(
      `SELECT id, status, total_cents FROM sales WHERE id = ?`,
      saleId,
    );
    if (!sale) throw new SaleError("not_found", "That sale no longer exists.");
    if (sale.status === "voided") throw new SaleError("already_voided", "That sale is already voided.");

    const moves = all<{ item_id: number; delta_milli: number }>(
      `SELECT item_id, delta_milli FROM stock_movements
        WHERE ref_type = 'sale' AND ref_id = ? AND reason = 'sale'`,
      saleId,
    );
    for (const m of moves) {
      postMovement({
        itemId: m.item_id,
        deltaMilli: -m.delta_milli,
        reason: "sale_void",
        refType: "sale",
        refId: saleId,
        userId,
        note: why,
      });
    }

    // And the containers. A jerrican that was sold stands on the shelf again;
    // one that was opened to pour a loose sale stays open, and its contents
    // come back as loose — which is what is actually standing in the yard.
    returnFilled(saleId, userId, why);

    run(
      `UPDATE sales
          SET status = 'voided', void_reason = ?, voided_by = ?, voided_at = datetime('now')
        WHERE id = ?`,
      why,
      userId,
      saleId,
    );

    audit(userId, "void_sale", "sale", saleId, `${formatKes(sale.total_cents)} voided: ${why}`);
  });
}

// ------------------------------------------------------------------ credit

export interface CreditStatus {
  customerId: number;
  name: string;
  limitCents: number;
  outstandingCents: number;
  afterCents: number;
  /** Past a limit the owner actually agreed. */
  exceeds: boolean;
  /** No limit has ever been agreed for this customer. */
  noLimitAgreed: boolean;
  /** Either of the above: this credit needs the owner, in person. */
  needsApproval: boolean;
}

/** What a customer already owes, from the sales themselves — never a cached column. */
export function customerOutstanding(customerId: number): number {
  const row = get<{ owed: number }>(
    `SELECT COALESCE(SUM(total_cents - paid_cents), 0) AS owed
       FROM sales
      WHERE customer_id = ? AND status = 'completed'`,
    customerId,
  );
  return row?.owed ?? 0;
}

/**
 * Whether adding `addCents` of debt would push a customer past their limit.
 * The counter warns; it does not block — the owner decides who gets stretched.
 */
export function creditStatus(customerId: number, addCents: number): CreditStatus | null {
  const c = get<{ id: number; name: string; credit_limit_cents: number }>(
    `SELECT id, name, credit_limit_cents FROM customers WHERE id = ?`,
    customerId,
  );
  if (!c) return null;

  const outstandingCents = customerOutstanding(customerId);
  const afterCents = outstandingCents + addCents;

  /**
   * A limit of zero is not "unlimited" — it is "no credit agreed yet".
   *
   * It used to read as unlimited, which meant every customer whose limit had
   * never been set could take any amount on credit with nothing said. That is
   * the whole gate, defeated by a default value. Anyone the owner trusts has a
   * number against their name; everyone else needs him at the counter.
   */
  const noLimitAgreed = c.credit_limit_cents <= 0;
  const exceeds = !noLimitAgreed && afterCents > c.credit_limit_cents;

  return {
    customerId: c.id,
    name: c.name,
    limitCents: c.credit_limit_cents,
    outstandingCents,
    afterCents,
    exceeds,
    noLimitAgreed,
    needsApproval: noLimitAgreed || exceeds,
  };
}

// -------------------------------------------------------------- owner PIN

/**
 * Verify a PIN against every active owner, returning who approved.
 *
 * Checking all owners (rather than "the" owner) means a second director can
 * authorise a discount without sharing one PIN — and the audit line names them.
 */
export function authoriseOwnerPin(pin: string): number | null {
  const candidate = (pin ?? "").trim();
  if (!candidate) return null;

  /*
    Counted, like the sign-in is.

    Every caller of this is behind a sign-in, which is not the protection it
    sounds like: an attendant IS signed in, and these four digits are what
    stand between them and cost prices, margins and the recipes. Unwatched,
    one logged-in phone can work through ten thousand guesses. See
    `login-guard.ts` for why the answer is a growing wait and not a lock.
  */
  if (ownerPinThrottle().blocked) {
    audit(null, "owner_pin_throttled", "user", null, "too many wrong owner PINs");
    return null;
  }

  const owners = all<{ id: number; pin_hash: string }>(
    `SELECT id, pin_hash FROM users WHERE role = 'owner' AND active = 1`,
  );
  for (const o of owners) {
    if (verifyPin(candidate, o.pin_hash)) {
      audit(o.id, "owner_pin_ok", "user", o.id);
      return o.id;
    }
  }
  audit(null, "owner_pin_failed", "user", null);
  return null;
}

// ------------------------------------------------------------------ reads

export interface SaleRow {
  id: number;
  at: string;
  tier: Tier;
  total_cents: number;
  paid_cents: number;
  status: "completed" | "voided";
  void_reason: string | null;
  voided_at: string | null;
  user_name: string | null;
  voided_by_name: string | null;
  customer_name: string | null;
  methods: string | null;
  line_count: number;
}

/** Newest first, one page at a time — the sales table only ever grows. */
export type SaleFilter = "all" | "unpaid" | "credit" | "voided";

export interface SaleQuery {
  page?: number;
  perPage?: number;
  /** A customer, an attendant, a receipt number, or a word from a void reason. */
  q?: string;
  /** Business dates, inclusive. Null means every sale there has ever been. */
  range?: DateRange | null;
  state?: SaleFilter;
}

/**
 * A page of the sales record, filtered the way somebody actually looks for one.
 *
 * WHAT WAS WRONG WITH IT. This screen showed every sale there has ever been,
 * twenty at a time, newest first, with no search and no dates. Finding the sale
 * a customer is asking about meant turning pages until you reached the day —
 * which on a shop doing thirty sales a day is a page for every hour of trading.
 * The record was complete and unusable, which is its own kind of missing.
 *
 * Four ways in, because they are the four ways the question arrives: by name
 * ("Mama Njeri was in on Tuesday"), by receipt number ("what was #418"), by
 * date ("what did we take on the 22nd"), and by standing ("who still owes").
 * They compose, so "unpaid, this month, Njeri" is one query rather than three
 * screens.
 *
 * The count is the count of what matches, not of the table: a pager that says
 * "1,400 sales" while showing a filtered eleven is lying about both.
 */
export function listSales(query: SaleQuery | number = {}, perPageArg?: number): {
  rows: SaleRow[];
  total: number;
  page: number;
  pages: number;
} {
  // The old shape — listSales(page, perPage) — still works. Several screens and
  // the export call it that way and there is nothing wrong with the call.
  const q: SaleQuery =
    typeof query === "number" ? { page: query, perPage: perPageArg } : query;

  const size = Math.max(1, Math.min(100, Math.trunc(q.perPage ?? SALES_PAGE_SIZE)));
  const needle = (q.q ?? "").trim();
  const state = q.state ?? "all";

  const where: string[] = [];
  const args: unknown[] = [];

  const dates = rangeClause("s.at", q.range ?? null);
  if (dates.sql) {
    where.push(dates.sql.replace(/^ AND /, ""));
    args.push(...dates.params);
  }

  if (state === "unpaid") where.push(`s.status = 'completed' AND s.paid_cents < s.total_cents`);
  else if (state === "credit") where.push(`s.customer_id IS NOT NULL AND s.status = 'completed'`);
  else if (state === "voided") where.push(`s.status = 'voided'`);

  if (needle) {
    /*
      A receipt number is typed as "418" or as "#418", and both have to find
      sale 418 rather than every sale whose total happens to contain 418. So a
      bare number matches the id exactly, and everything else is a text search
      across the names and the void reason.
    */
    const bare = needle.replace(/^#/, "");
    const asId = /^\d+$/.test(bare) ? Number(bare) : null;
    const like = `%${needle.toLowerCase()}%`;
    /*
      And by what was in the sale.

      The fourth question people actually arrive with is "which sales had
      Ungerol in them" — asked whenever a cost or a price looks wrong and
      somebody needs the lines it touched. The name is snapshotted on the line,
      so this finds a sale under the name the product carried that day even if
      it has been renamed since.
    */
    const sold = `EXISTS (SELECT 1 FROM sale_lines sl
                           WHERE sl.sale_id = s.id AND lower(sl.name_snapshot) LIKE ?)`;
    if (asId !== null) {
      where.push(`(s.id = ? OR lower(c.name) LIKE ? OR lower(u.name) LIKE ? OR ${sold})`);
      args.push(asId, like, like, like);
    } else {
      where.push(
        `(lower(c.name) LIKE ? OR lower(u.name) LIKE ? OR lower(s.void_reason) LIKE ? ` +
          `OR lower(s.note) LIKE ? OR ${sold})`,
      );
      args.push(like, like, like, like, like);
    }
  }

  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const from = `FROM sales s
       LEFT JOIN users u      ON u.id = s.user_id
       LEFT JOIN users vu     ON vu.id = s.voided_by
       LEFT JOIN customers c  ON c.id = s.customer_id`;

  const total = get<{ n: number }>(`SELECT COUNT(*) AS n ${from} ${clause}`, ...args)?.n ?? 0;
  const pages = Math.max(1, Math.ceil(total / size));
  const current = Math.min(Math.max(1, Math.trunc(q.page ?? 1) || 1), pages);

  const rows = all<SaleRow>(
    `SELECT s.id, s.at, s.tier, s.total_cents, s.paid_cents, s.status,
            s.void_reason, s.voided_at,
            u.name  AS user_name,
            vu.name AS voided_by_name,
            c.name  AS customer_name,
            (SELECT GROUP_CONCAT(DISTINCT p.method) FROM payments p WHERE p.sale_id = s.id) AS methods,
            (SELECT COUNT(*) FROM sale_lines l WHERE l.sale_id = s.id) AS line_count
       ${from}
      ${clause}
      ORDER BY s.at DESC, s.id DESC
      LIMIT ? OFFSET ?`,
    ...args,
    size,
    (current - 1) * size,
  );

  return { rows, total, page: current, pages };
}

/** How many sales sit under each standing, for the numbers on the filter chips. */
export function saleFilterCounts(range: DateRange | null, needle = ""): Record<SaleFilter, number> {
  const count = (state: SaleFilter) =>
    listSales({ page: 1, perPage: 1, range, state, q: needle }).total;
  return {
    all: count("all"),
    unpaid: count("unpaid"),
    credit: count("credit"),
    voided: count("voided"),
  };
}

export interface SaleLineRow {
  sale_id: number;
  name_snapshot: string;
  units: number;
  qty_milli: number;
  unit_price_cents: number;
  line_total_cents: number;
  /** Per kg / L when the line was weighed; 0 when it was sold whole. */
  rate_cents: number;
  /** The canonical unit `qty_milli` is counted in, for weighed lines. */
  canonical_unit: "kg" | "L" | "pcs";
  /**
   * An ingredient of a mixed product rather than something the customer chose.
   *
   * It carries no money — the price was agreed for the product — and between
   * them these lines ARE the recipe, so no screen may show them to anybody but
   * the owner.
   */
  is_component: number;
  /**
   * What this line cost the shop, frozen at the moment of sale.
   *
   * On the row because "what did we make on that sale" had no answer anywhere
   * on screen — it lived only in the CSV export, which meant the shop could not
   * check a figure it had been shown without asking somebody to pull a file.
   * Whether it is SHOWN is the screen's business: it is a cost, and costs are
   * the owner's.
   */
  cost_cents: number;
}

/** Lines for a whole page of sales in one query, rather than one query per row. */
export function saleLinesFor(saleIds: readonly number[]): SaleLineRow[] {
  if (!saleIds.length) return [];
  const marks = saleIds.map(() => "?").join(",");
  return all<SaleLineRow>(
    `SELECT l.sale_id, l.name_snapshot, l.units, l.qty_milli,
            l.unit_price_cents, l.line_total_cents, l.rate_cents, l.cost_cents,
            COALESCE(i.canonical_unit, 'kg') AS canonical_unit,
            CASE WHEN l.is_kit = 1 AND l.line_total_cents = 0 THEN 1 ELSE 0 END AS is_component
       FROM sale_lines l
       LEFT JOIN items i ON i.id = l.item_id
      WHERE l.sale_id IN (${marks})
      ORDER BY l.id`,
    ...saleIds,
  );
}

/**
 * The items that shift, so the common sale needs no searching.
 * Today's own sales if the day has started; otherwise the past week's, because
 * an empty row at 8am helps nobody.
 */
export function topSellerItemIds(limit = 6): number[] {
  // Nairobi is UTC+3 with no daylight saving, so the shop's day is the UTC
  // timestamp shifted three hours. Grouping by raw UTC would move the evening's
  // best sellers onto tomorrow's row.
  // Ranked by how often a thing is sold, not by how much of it goes out. A
  // weighed line counts once whether it was 200 g or 200 kg, which is right for
  // a shortcut strip: the point is the tile the attendant reaches for most, and
  // one drum of caustic must not push nine everyday sales off the row.
  const query = (clause: string) =>
    all<{ item_id: number }>(
      `SELECT sl.item_id AS item_id, COUNT(*) AS n
         FROM sale_lines sl
         JOIN sales s ON s.id = sl.sale_id
        WHERE s.status = 'completed'
          AND sl.item_id IS NOT NULL
          AND ${clause}
        GROUP BY sl.item_id
        ORDER BY n DESC, sl.item_id
        LIMIT ?`,
      limit,
    ).map((r) => r.item_id);

  const today = query(`date(s.at, '+3 hours') = date('now', '+3 hours')`);
  return today.length ? today : query(`s.at >= datetime('now', '-7 days')`);
}

// ------------------------------------------------------- repeating an order

export interface LastOrderLine {
  itemId: number;
  /** The name as it was sold, so a renamed item is still recognisable. */
  name: string;
  units: number;
  /** How much substance, for an item sold by weight. */
  qtyMilli: number;
  /** True when this item is priced per kg / L, so `qtyMilli` is the order. */
  weighed: boolean;
  /** False if the item has since been retired or made unsellable. */
  available: boolean;
}

export interface LastOrder {
  saleId: number;
  at: string;
  lines: LastOrderLine[];
}

/**
 * What this customer bought last time.
 *
 * Wholesale regulars order the same thing most weeks, and re-ringing a
 * twelve-line order by hand is where the counter loses its morning. This
 * returns only *what* and *how many* — never the prices. Today's prices are
 * applied when the cart is filled, because a price agreed three weeks ago is
 * not a price agreed today, and quietly reviving an old one would be a way to
 * sell below the floor with nobody deciding to.
 *
 * Voided sales are skipped: "the same as last time" must not mean the mistake.
 */
export function lastOrderFor(customerId: number): LastOrder | null {
  const sale = get<{ id: number; at: string }>(
    `SELECT id, at FROM sales
      WHERE customer_id = ? AND status = 'completed'
      ORDER BY at DESC, id DESC
      LIMIT 1`,
    customerId,
  );
  if (!sale) return null;

  const rows = all<{
    item_id: number | null;
    name_snapshot: string;
    units: number;
    qty_milli: number;
    active: number;
    sellable: number;
    price_basis: PriceBasis | null;
  }>(
    `SELECT sl.item_id, sl.name_snapshot, sl.units, sl.qty_milli,
            COALESCE(i.active, 0) AS active, COALESCE(i.sellable, 0) AS sellable,
            i.price_basis
       FROM sale_lines sl
       LEFT JOIN items i ON i.id = sl.item_id
      WHERE sl.sale_id = ?
      ORDER BY sl.id`,
    sale.id,
  );

  return {
    saleId: sale.id,
    at: sale.at,
    lines: rows
      .filter((r): r is typeof r & { item_id: number } => r.item_id !== null)
      .map((r) => ({
        itemId: r.item_id,
        name: r.name_snapshot,
        units: r.units,
        qtyMilli: r.qty_milli,
        // Read from the item as it stands today, not from the old line: what
        // matters is how this thing would be re-ordered now.
        weighed: r.price_basis === "unit",
        available: r.active === 1 && r.sellable === 1,
      })),
  };
}
