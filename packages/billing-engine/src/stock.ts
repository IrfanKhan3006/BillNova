import { Decimal, money, multiply, toAmount, toQuantity } from './money';

/**
 * The stock ledger domain, as pure in-memory types and derivations.
 *
 * Why this lives here and not in the API: `Product.stock` was a single
 * mutable counter, overwritten in place with `{ stock: { decrement: qty } }`.
 * A counter cannot answer any of the questions the roadmap needs answered --
 * what was on hand on 31 March, what is this stock worth, which batch is
 * expiring, which warehouse holds it, and what does inventory contribute to
 * the Balance Sheet. None of that is recoverable once the previous value has
 * been overwritten.
 *
 * So stock becomes what the money side already is: an append-only ledger of
 * movements, with the balance *derived* by summing them. `Product.stock`
 * stays as a derived cache, because reads all over the product list, the
 * billing form and the reports depend on it -- but it is no longer the
 * source of truth, and `recomputeOnHand` can rebuild it from the movements
 * at any time.
 *
 * It is deliberately database-free, for the same reason `ledger.ts` is: the
 * derivations are the part that must be right, and they should be testable
 * without a connection (roadmap section 2.5 names the absence of tests on
 * this code as the largest execution risk in the plan).
 *
 * Quantities are at `Decimal(18,4)` and rates at `Decimal(18,2)`, matching
 * the columns. Every arithmetic step goes through `./money`.
 *
 * See docs/ACCOUNTING_ROADMAP.md section 3 (F3).
 */

/**
 * Why a movement happened. This is the *reason*, not the direction -- the
 * direction is carried by the sign of the quantity, so that deriving a
 * balance is a plain sum and can never disagree with an interpretation of
 * the type.
 *
 * Stored as a string column rather than a Postgres enum, matching how
 * `supplyType` and the status fields in this schema are stored: adding a
 * reason (a stock journal, a manufacturing issue) must not need a migration.
 */
export type StockMovementType =
  /** Baseline written when the ledger is seeded from the existing counter. */
  | 'OPENING'
  /** Goods received against a purchase invoice. */
  | 'PURCHASE'
  /** Goods sold on an invoice. */
  | 'SALE'
  /** Goods gone out on a delivery challan, before or without a bill. */
  | 'DELIVERY'
  /** A customer returned goods (credit note). */
  | 'SALES_RETURN'
  /** Goods sent back to a vendor (debit note). */
  | 'PURCHASE_RETURN'
  /** A cancellation or correction that reverses an earlier movement. */
  | 'REVERSAL'
  /** A counted-stock correction, with no source document behind it. */
  | 'ADJUSTMENT'
  /** Between warehouses. Two movements, one of each, same source. */
  | 'TRANSFER_IN'
  | 'TRANSFER_OUT';

/**
 * The document a movement is attributable to.
 *
 * Attribution is not optional. Every movement names the document that caused
 * it, so that from any stock figure you can get back to the paperwork, and
 * so that a document's effect on stock can be found, reversed, or checked for
 * having already been applied. `MANUAL` is the one case with no document, and
 * then `sourceId` is the adjustment's own id.
 */
export type StockSourceType =
  | 'INVOICE'
  | 'PURCHASE_INVOICE'
  | 'DELIVERY_CHALLAN'
  | 'CREDIT_NOTE'
  | 'DEBIT_NOTE'
  | 'STOCK_ADJUSTMENT'
  | 'OPENING_BALANCE';

/**
 * One line of the stock ledger. Append-only: nothing ever updates or deletes
 * a movement. A mistake is corrected by appending its reverse, exactly as a
 * posted journal entry is (roadmap F4).
 */
export interface StockMovement {
  productId: string;
  /**
   * Signed, in the product's own unit. Positive brings stock in, negative
   * takes it out. Signed rather than a quantity-plus-direction pair because
   * then the balance is `sum(quantity)` and there is no second field that
   * could contradict it.
   */
  quantity: Decimal;
  /**
   * Per-unit value of this movement, for valuation later (FIFO or weighted
   * average, roadmap Phase 3). Cost price on the way in, selling price on
   * the way out. Never negative, whatever the sign of the quantity.
   */
  rate: Decimal;
  type: StockMovementType;
  sourceType: StockSourceType;
  sourceId: string;
  /** When the goods moved, which is not always when the row was written. */
  date: Date;
  warehouseId?: string | null;
  batchNumber?: string | null;
  serialNumber?: string | null;
  expiryDate?: Date | null;
}

/** A movement before its direction has been applied. */
export interface StockMovementDraft extends Omit<StockMovement, 'quantity'> {
  /** Unsigned quantity; `direction` decides the sign. */
  quantity: Decimal | number | string;
  direction: StockDirection;
}

export type StockDirection = 'IN' | 'OUT';

/** Zero at quantity scale. */
export const ZERO_QTY: Decimal = toQuantity(0);

/** Reads any input as a quantity (4dp, half-up). Absent means zero. */
export function quantity(value: Decimal | number | string | null | undefined) {
  return toQuantity(value);
}

/** Sums quantities at quantity scale. Empty sum is zero. */
export function sumQuantities(
  values: (Decimal | number | string | null | undefined)[],
): Decimal {
  return toQuantity(
    values.reduce<Decimal>((acc, v) => acc.plus(money(v)), ZERO_QTY),
  );
}

/** Exact equality at quantity scale. Never compare quantities with `===`. */
export function quantitiesEqual(
  a: Decimal | number | string | null | undefined,
  b: Decimal | number | string | null | undefined,
): boolean {
  return toQuantity(a).equals(toQuantity(b));
}

/**
 * Applies a direction to an unsigned quantity. The one place a sign is
 * decided, so 'OUT' can never be recorded as a positive by a caller that
 * forgot the minus.
 */
export function signedQuantity(
  value: Decimal | number | string | null | undefined,
  direction: StockDirection,
): Decimal {
  const qty = toQuantity(value).abs();
  return direction === 'OUT' ? toQuantity(qty.negated()) : qty;
}

/** Turns a draft into the movement that gets appended. */
export function toMovement(draft: StockMovementDraft): StockMovement {
  const { direction, quantity: qty, ...rest } = draft;
  return {
    ...rest,
    quantity: signedQuantity(qty, direction),
    rate: toAmount(money(rest.rate).abs()),
  };
}

/**
 * On-hand quantity: the sum of every movement handed in. This is the whole
 * of the derivation, and it is the reason the ledger is signed.
 */
export function onHand(movements: Pick<StockMovement, 'quantity'>[]): Decimal {
  return sumQuantities(movements.map((m) => m.quantity));
}

/** On-hand per product, for recomputing many caches in one pass. */
export function onHandByProduct(
  movements: Pick<StockMovement, 'productId' | 'quantity'>[],
): Map<string, Decimal> {
  const totals = new Map<string, Decimal>();

  for (const m of movements) {
    const running = totals.get(m.productId) ?? ZERO_QTY;
    totals.set(m.productId, sumQuantities([running, m.quantity]));
  }

  return totals;
}

/**
 * As-on-date stock: the question a counter can never answer. Inclusive of
 * the whole of `asOn`'s day is the caller's business -- pass the end of the
 * day if that is what is meant.
 */
export function onHandAsOn(
  movements: Pick<StockMovement, 'quantity' | 'date'>[],
  asOn: Date,
): Decimal {
  return onHand(movements.filter((m) => m.date.getTime() <= asOn.getTime()));
}

/** On-hand in one warehouse. Movements with no warehouse are unlocated. */
export function onHandInWarehouse(
  movements: Pick<StockMovement, 'quantity' | 'warehouseId'>[],
  warehouseId: string | null,
): Decimal {
  return onHand(
    movements.filter((m) => (m.warehouseId ?? null) === warehouseId),
  );
}

/** On-hand for one batch, for expiry and recall handling. */
export function onHandInBatch(
  movements: Pick<StockMovement, 'quantity' | 'batchNumber'>[],
  batchNumber: string,
): Decimal {
  return onHand(movements.filter((m) => m.batchNumber === batchNumber));
}

/**
 * True when the cached `Product.stock` agrees with the ledger. A drift check
 * worth running in a report: if this is ever false, the cache was written by
 * something that did not append a movement.
 */
export function cacheMatchesLedger(
  cached: Decimal | number | string | null | undefined,
  movements: Pick<StockMovement, 'quantity'>[],
): boolean {
  return quantitiesEqual(cached, onHand(movements));
}

/** The value a single movement carries: signed quantity times its rate. */
export function movementValue(
  movement: Pick<StockMovement, 'quantity' | 'rate'>,
): Decimal {
  return multiply(movement.quantity, movement.rate);
}

/**
 * Weighted-average cost of what is on hand, from the inward movements only.
 * The simpler of the two valuation methods, and enough to tie inventory to
 * the Balance Sheet; FIFO lot tracking is Phase 3 and will read the same
 * rows. Returns zero when nothing has come in.
 */
export function weightedAverageCost(
  movements: Pick<StockMovement, 'quantity' | 'rate'>[],
): Decimal {
  const inwards = movements.filter((m) => m.quantity.isPositive() && !m.quantity.isZero());
  const qty = sumQuantities(inwards.map((m) => m.quantity));

  if (qty.isZero()) return toAmount(0);

  const value = inwards.reduce<Decimal>(
    (acc, m) => acc.plus(multiply(m.quantity, m.rate)),
    toAmount(0),
  );

  return toAmount(value.dividedBy(qty));
}

/** Exported for the drift report's message, and for tests. */
export function describeDrift(
  cached: Decimal | number | string | null | undefined,
  movements: Pick<StockMovement, 'quantity'>[],
): { derived: Decimal; cached: Decimal; matches: boolean } {
  const derived = onHand(movements);
  const cachedQty = toQuantity(cached);
  // Compared at quantity scale, not `money.equals`, which would round both
  // to paise and call 1.0025 kg and 1.0024 kg the same thing.
  return {
    derived,
    cached: cachedQty,
    matches: quantitiesEqual(derived, cachedQty),
  };
}
