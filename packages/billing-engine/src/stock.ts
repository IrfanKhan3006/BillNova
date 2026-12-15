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
  | 'OPENING_BALANCE'
  /** A transfer between warehouses: two movements, one source. */
  | 'STOCK_TRANSFER'
  /** A stock journal -- consumption, production, scrap. */
  | 'STOCK_JOURNAL';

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


/* ===================================================================== */
/* Tracking, batches and expiry                                           */
/* ===================================================================== */

/**
 * How closely a product's units are tracked.
 *
 * WHY THIS IS A PRODUCT-LEVEL DECISION AND NOT A GLOBAL SETTING
 *
 * A shop sells paracetamol strips and phone chargers from the same counter.
 * The strips have a batch and an expiry that a drug inspector can demand; the
 * chargers have neither and never will. Asking for a batch number on every
 * line would train the user to type "-" into the box, which is worse than not
 * asking: the column would then be full of data that looks real and is not.
 *
 *   NONE   -- a quantity, nothing more. The default, and right for most.
 *   BATCH  -- units move in identifiable lots. Medicines, food, paint,
 *             chemicals, anything with a manufacturing run behind it.
 *   SERIAL -- every single unit is identifiable. Phones, appliances,
 *             machines. A serial movement is always one unit, which is
 *             checked, because two units cannot share a serial number.
 */
export type TrackingMode = 'NONE' | 'BATCH' | 'SERIAL';

/** What a product needs on each line, as the services and the UI read it. */
export interface TrackingPolicy {
  mode: TrackingMode;
  /** Expiry is asked for separately: a batch may or may not perish. */
  tracksExpiry: boolean;
}

export const NO_TRACKING: TrackingPolicy = {
  mode: 'NONE',
  tracksExpiry: false,
};

/**
 * What a movement must carry to satisfy a product's tracking policy.
 *
 * Returns the reasons it does not, as sentences fit to show a user. An empty
 * array means the line is acceptable.
 *
 * Checked in the engine rather than in a DTO because the rule depends on the
 * product, which a DTO cannot see, and because getting it wrong is silent:
 * a batch-tracked line saved with no batch number is a row that can never be
 * traced to a lot, and no later migration can recover what it was.
 */
export function trackingProblems(
  policy: TrackingPolicy,
  line: {
    quantity: Decimal | number | string;
    batchNumber?: string | null;
    serialNumber?: string | null;
    expiryDate?: Date | null;
  },
): string[] {
  const problems: string[] = [];
  const qty = toQuantity(line.quantity);

  if (policy.mode === 'BATCH' && !line.batchNumber?.trim()) {
    problems.push('This product is tracked by batch, so the line needs a batch number.');
  }

  if (policy.mode === 'SERIAL') {
    if (!line.serialNumber?.trim()) {
      problems.push('This product is tracked by serial number, so the line needs one.');
    }
    // One serial is one thing. A line for three of them is three lines.
    if (!qty.abs().equals(toQuantity(1))) {
      problems.push(
        `A serial number identifies a single unit, so the quantity must be 1, not ${qty.toString()}.`,
      );
    }
  }

  if (policy.tracksExpiry && !line.expiryDate) {
    problems.push('This product carries an expiry date, so the line needs one.');
  }

  // A batch number on an untracked product is not an error worth refusing --
  // it is extra information, and refusing it would block a user who knows
  // something the product record does not.

  return problems;
}

/** One lot of stock as it stands now. */
export interface BatchBalance {
  batchNumber: string | null;
  expiryDate: Date | null;
  warehouseId: string | null;
  quantity: Decimal;
  /** Weighted-average cost of what remains in this lot. */
  rate: Decimal;
}

/**
 * The lots on hand, from the movements.
 *
 * Grouped by batch *and* warehouse, because the same lot split across two
 * locations is two things to anyone picking stock. Lots that have gone to
 * zero are dropped: they are history, and a picking list showing a lot with
 * nothing in it is noise. Negative lots are kept, because a negative lot
 * means something was issued that was never received and hiding it would
 * hide the error.
 */
export function batchesOnHand(
  movements: Pick<
    StockMovement,
    'quantity' | 'rate' | 'batchNumber' | 'expiryDate' | 'warehouseId'
  >[],
): BatchBalance[] {
  const key = (m: { batchNumber?: string | null; warehouseId?: string | null }) =>
    `${m.batchNumber ?? ''}\u0000${m.warehouseId ?? ''}`;

  const groups = new Map<
    string,
    {
      batchNumber: string | null;
      expiryDate: Date | null;
      warehouseId: string | null;
      quantity: Decimal;
      inQty: Decimal;
      inValue: Decimal;
    }
  >();

  for (const m of movements) {
    const k = key(m);
    const g = groups.get(k) ?? {
      batchNumber: m.batchNumber ?? null,
      expiryDate: m.expiryDate ?? null,
      warehouseId: m.warehouseId ?? null,
      quantity: ZERO_QTY,
      inQty: ZERO_QTY,
      inValue: toAmount(0),
    };

    g.quantity = sumQuantities([g.quantity, m.quantity]);

    // Cost comes from what came in. An outward movement carries a selling
    // price, and averaging that into a cost would value stock at what it was
    // sold for.
    if (m.quantity.isPositive() && !m.quantity.isZero()) {
      g.inQty = sumQuantities([g.inQty, m.quantity]);
      g.inValue = g.inValue.plus(multiply(m.quantity, m.rate));
    }

    // An expiry date arriving on a later movement for the same lot fills one
    // that was missing, but never overwrites one already known: the first
    // receipt of a lot is the authority on when it expires.
    if (!g.expiryDate && m.expiryDate) g.expiryDate = m.expiryDate;

    groups.set(k, g);
  }

  return [...groups.values()]
    .filter((g) => !g.quantity.isZero())
    .map((g) => ({
      batchNumber: g.batchNumber,
      expiryDate: g.expiryDate,
      warehouseId: g.warehouseId,
      quantity: g.quantity,
      rate: g.inQty.isZero() ? toAmount(0) : toAmount(g.inValue.dividedBy(g.inQty)),
    }))
    .sort(compareForIssue);
}

/**
 * Which lot to take from first.
 *
 * FEFO -- first expiry, first out -- not FIFO, and the difference matters. A
 * lot received last month that expires next week must go before a lot
 * received last year that expires in 2029, or the first will expire on the
 * shelf. For lots with no expiry this falls back to batch order, which for a
 * sortable batch number is receipt order in practice.
 *
 * A lot with no expiry date sorts *after* every dated lot, because an
 * undated lot cannot go bad and a dated one can.
 */
function compareForIssue(a: BatchBalance, b: BatchBalance): number {
  const ax = a.expiryDate?.getTime();
  const bx = b.expiryDate?.getTime();

  if (ax !== undefined && bx !== undefined) {
    if (ax !== bx) return ax - bx;
  } else if (ax !== undefined) {
    return -1;
  } else if (bx !== undefined) {
    return 1;
  }

  return (a.batchNumber ?? '').localeCompare(b.batchNumber ?? '');
}

/** One lot's share of an issue. */
export interface Allocation {
  batchNumber: string | null;
  expiryDate: Date | null;
  warehouseId: string | null;
  quantity: Decimal;
  rate: Decimal;
}

export interface AllocationResult {
  allocations: Allocation[];
  /** What could not be covered. Zero when the issue is fully allocated. */
  shortfall: Decimal;
}

/**
 * Spread a quantity going out across the lots on hand, first expiry first.
 *
 * Returns a shortfall rather than throwing, because whether a short issue is
 * allowed is a policy question the caller owns: a stock adjustment writing
 * off spoilage may legitimately exceed what the ledger thinks is there,
 * whereas a sales invoice normally may not.
 *
 * Expired lots are skipped when `asOn` is given. Issuing expired stock is
 * not a rounding error to be absorbed quietly -- it is the thing batch
 * tracking exists to prevent -- so they are left out and reported as a
 * shortfall, which makes the caller deal with it.
 */
export function allocateIssue(
  lots: BatchBalance[],
  required: Decimal | number | string,
  options: { asOn?: Date; warehouseId?: string | null } = {},
): AllocationResult {
  let remaining = toQuantity(required).abs();
  const allocations: Allocation[] = [];

  const usable = lots
    .filter((l) => l.quantity.isPositive() && !l.quantity.isZero())
    .filter((l) =>
      options.warehouseId === undefined
        ? true
        : (l.warehouseId ?? null) === options.warehouseId,
    )
    .filter((l) =>
      options.asOn && l.expiryDate
        ? l.expiryDate.getTime() >= options.asOn.getTime()
        : true,
    )
    .sort(compareForIssue);

  for (const lot of usable) {
    if (!remaining.isPositive() || remaining.isZero()) break;

    const take = remaining.greaterThan(lot.quantity) ? lot.quantity : remaining;

    allocations.push({
      batchNumber: lot.batchNumber,
      expiryDate: lot.expiryDate,
      warehouseId: lot.warehouseId,
      quantity: toQuantity(take),
      rate: lot.rate,
    });

    remaining = toQuantity(remaining.minus(take));
  }

  return { allocations, shortfall: toQuantity(remaining) };
}

/** An expiry bucket, for the report that stops stock dying on the shelf. */
export interface ExpiryBucket {
  label: string;
  /** Days from `asOn`; null on the expired and the undated buckets. */
  withinDays: number | null;
  quantity: Decimal;
  value: Decimal;
  lots: BatchBalance[];
}

/**
 * Lots grouped by how close they are to expiring.
 *
 * Expired stock is its own bucket and comes first, because it is not "very
 * nearly a problem", it is already a loss and in a regulated trade a
 * liability. Undated lots are a bucket too rather than being dropped, so the
 * quantities on this report add up to the quantity on the stock report --
 * a report whose total silently disagrees with another report is worse than
 * no report.
 */
export function expiryBuckets(
  lots: BatchBalance[],
  asOn: Date = new Date(),
  thresholds: number[] = [30, 60, 90],
): ExpiryBucket[] {
  const day = 24 * 60 * 60 * 1000;
  const start = new Date(asOn);
  start.setHours(0, 0, 0, 0);

  const buckets: ExpiryBucket[] = [
    { label: 'Expired', withinDays: null, quantity: ZERO_QTY, value: toAmount(0), lots: [] },
    ...thresholds.map((d) => ({
      label: `Within ${d} days`,
      withinDays: d,
      quantity: ZERO_QTY,
      value: toAmount(0),
      lots: [] as BatchBalance[],
    })),
    {
      label: `Beyond ${thresholds[thresholds.length - 1]} days`,
      withinDays: null,
      quantity: ZERO_QTY,
      value: toAmount(0),
      lots: [],
    },
    { label: 'No expiry', withinDays: null, quantity: ZERO_QTY, value: toAmount(0), lots: [] },
  ];

  const put = (bucket: ExpiryBucket, lot: BatchBalance) => {
    bucket.lots.push(lot);
    bucket.quantity = sumQuantities([bucket.quantity, lot.quantity]);
    bucket.value = toAmount(bucket.value.plus(multiply(lot.quantity, lot.rate)));
  };

  for (const lot of lots) {
    if (!lot.expiryDate) {
      put(buckets[buckets.length - 1], lot);
      continue;
    }

    const days = Math.floor((lot.expiryDate.getTime() - start.getTime()) / day);

    if (days < 0) {
      put(buckets[0], lot);
      continue;
    }

    const idx = thresholds.findIndex((t) => days <= t);
    put(idx === -1 ? buckets[buckets.length - 2] : buckets[idx + 1], lot);
  }

  return buckets;
}

/* ===================================================================== */
/* Valuation                                                              */
/* ===================================================================== */

export type ValuationMethod = 'FIFO' | 'WEIGHTED_AVERAGE';

export interface ValuationResult {
  method: ValuationMethod;
  quantity: Decimal;
  value: Decimal;
  /** Value divided by quantity; zero when nothing is on hand. */
  rate: Decimal;
  /** What remains unconsumed, oldest first. FIFO only. */
  layers: { date: Date; quantity: Decimal; rate: Decimal }[];
}

/**
 * What the stock on hand is worth.
 *
 * FIFO walks the movements in date order and consumes the oldest layers
 * first, so the closing value is made of the most recent purchases -- which
 * is what both AS 2 and Ind AS 2 expect, and what an auditor will look for.
 *
 * TWO THINGS THIS DELIBERATELY DOES
 *
 * It values stock at cost and never at selling price. An outward movement
 * carries the price it was sold at, which is the right number for revenue and
 * the wrong number for inventory; taking it would write up stock to its
 * margin, which is the single most common inventory misstatement there is.
 * So only inward movements create layers, and outward movements consume them
 * at the layer's own rate.
 *
 * It tolerates issuing more than was received. If the layers run out, the
 * remainder is consumed at the last known rate rather than throwing, and the
 * quantity goes negative honestly. Real ledgers do go briefly negative --
 * goods arrive before the paperwork -- and a valuation that refused to
 * produce a number would take the whole Balance Sheet down with it.
 */
export function valueStock(
  movements: Pick<StockMovement, 'quantity' | 'rate' | 'date'>[],
  method: ValuationMethod = 'FIFO',
): ValuationResult {
  const qty = onHand(movements);

  if (method === 'WEIGHTED_AVERAGE') {
    const rate = weightedAverageCost(movements);
    return {
      method,
      quantity: qty,
      value: toAmount(multiply(qty, rate)),
      rate,
      layers: [],
    };
  }

  const ordered = [...movements].sort(
    (a, b) => a.date.getTime() - b.date.getTime(),
  );

  const layers: { date: Date; quantity: Decimal; rate: Decimal }[] = [];
  let lastRate = toAmount(0);

  for (const m of ordered) {
    if (m.quantity.isZero()) continue;

    if (m.quantity.isPositive()) {
      layers.push({ date: m.date, quantity: m.quantity, rate: m.rate });
      lastRate = m.rate;
      continue;
    }

    let out = toQuantity(m.quantity.abs());

    while ((out.isPositive() && !out.isZero()) && layers.length > 0) {
      const layer = layers[0];
      const take = out.greaterThan(layer.quantity) ? layer.quantity : out;

      layer.quantity = toQuantity(layer.quantity.minus(take));
      out = toQuantity(out.minus(take));
      lastRate = layer.rate;

      if (layer.quantity.isZero()) layers.shift();
    }

    // Issued more than was ever received. Carried at the last known rate,
    // which keeps the value and the quantity telling the same story.
    if (out.isPositive() && !out.isZero()) {
      layers.push({ date: m.date, quantity: toQuantity(out.negated()), rate: lastRate });
    }
  }

  const value = layers.reduce<Decimal>(
    (acc, l) => acc.plus(multiply(l.quantity, l.rate)),
    toAmount(0),
  );

  return {
    method,
    quantity: qty,
    value: toAmount(value),
    rate: qty.isZero() ? toAmount(0) : toAmount(value.dividedBy(qty)),
    layers,
  };
}

/**
 * Whether a product needs reordering, and by how much.
 *
 * `onOrder` matters: a shop that has already raised a purchase order for
 * 500 units does not need an alert telling it to order 500 units, and an
 * alert that fires anyway gets ignored along with the ones that matter.
 */
export function reorderStatus(args: {
  onHand: Decimal | number | string;
  reorderLevel: Decimal | number | string | null | undefined;
  reorderQuantity?: Decimal | number | string | null;
  onOrder?: Decimal | number | string | null;
}): { needsReorder: boolean; shortBy: Decimal; suggestedOrder: Decimal } {
  const level = toQuantity(args.reorderLevel);
  const have = toQuantity(args.onHand);
  const onOrder = toQuantity(args.onOrder);
  const effective = sumQuantities([have, onOrder]);

  if (level.isZero() || !level.isPositive()) {
    return { needsReorder: false, shortBy: ZERO_QTY, suggestedOrder: ZERO_QTY };
  }

  const needsReorder = effective.lessThan(level);
  const shortBy = needsReorder
    ? toQuantity(level.minus(effective))
    : ZERO_QTY;

  const batch = toQuantity(args.reorderQuantity);
  const suggestedOrder = !needsReorder
    ? ZERO_QTY
    : batch.isPositive() && !batch.isZero()
      ? batch
      : shortBy;

  return { needsReorder, shortBy, suggestedOrder };
}
