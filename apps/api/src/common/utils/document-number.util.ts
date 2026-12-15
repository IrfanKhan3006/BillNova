import * as crypto from 'crypto';
import { NotFoundException } from '@nestjs/common';
import {
  deriveSupplyType,
  resolveSupplyPlace,
  splitTax,
  type NumberedDocumentType,
  type SupplyType,
  toUqc,
} from '@billnova/billing-engine';

import { allocateUnusedFromSeries } from './number-series.util';

/**
 * Shared document numbering.
 *
 * Two schemes live here, and which one runs is a property of the tenant's
 * data rather than of this code:
 *
 *   1. `number_series`, when the tenant has a row for the document type. One
 *      atomic `UPDATE ... RETURNING` per number, so two concurrent requests
 *      cannot be handed the same one. See `number-series.util.ts`.
 *   2. The legacy tenant counter columns, when it does not. Read the counter,
 *      count the rows, take the higher, walk forward past collisions. This is
 *      the scheme every live tenant still numbers from, and it is racy -- the
 *      walk-forward loop hides the race rather than preventing it.
 *
 * Keeping the fallback is what makes the switchover safe: seeding a tenant
 * moves it to the atomic path, and nothing has to be deployed in step with
 * the data migration. The tenant columns can be dropped once every tenant is
 * seeded and the fallback stops being reached.
 *
 * Must be called inside a transaction so the counter bump and the document
 * insert commit together.
 */

type NumberedDelegate = {
  count: (args: any) => Promise<number>;
  findFirst: (args: any) => Promise<any>;
};

export interface DocumentNumberConfig {
  /** Prisma delegate for the document table, e.g. tx.quotation */
  delegate: NumberedDelegate;
  /** Column holding the human-readable number, e.g. 'quotationNumber' */
  numberField: string;
  /**
   * Tenant column holding the counter, e.g. 'quotationCounter'.
   *
   * Optional. A document type with no counter column -- stock transfers,
   * adjustments and journals have none -- omits it, and then no tenant row is
   * touched at all. Passing a column that is not a counter (`id`, say) used
   * to be the only way to opt out and wrote the counter into that column,
   * which failed loudly on `id` and would have silently corrupted anything
   * else.
   */
  counterField?: string;
  prefix: string;
  currentCounter: number;
  /**
   * The `number_series` document type to draw from, when the tenant has been
   * seeded. Omitted means series allocation is skipped entirely and the legacy
   * counter is used -- which is how a caller opts out rather than silently
   * getting the wrong series.
   */
  seriesType?: NumberedDocumentType;
  /**
   * The branch raising the document, when one was named.
   *
   * A branch numbers from its own series row and never from the business-wide
   * one, so this does not fall back: see the throw below.
   */
  branchId?: string | null;
}

export interface GeneratedDocumentNumber {
  documentNumber: string;
  nextCounter: number;
}

export async function generateDocumentNumber(
  tx: any,
  tenantId: string,
  config: DocumentNumberConfig,
): Promise<GeneratedDocumentNumber> {
  const { delegate, numberField, prefix, currentCounter } = config;

  const isTaken = async (documentNumber: string) =>
    Boolean(
      await delegate.findFirst({
        where: { tenantId, [numberField]: documentNumber },
        select: { id: true },
      }),
    );

  // Scheme 1: the tenant's own series, if it has one.
  if (config.seriesType) {
    const allocated = await allocateUnusedFromSeries(
      tx,
      tenantId,
      config.seriesType,
      isTaken,
      { branchId: config.branchId ?? null },
    );

    // A branch with no series row is a configuration fault, not a tenant that
    // has yet to be seeded. Scheme 2 below would hand out a business-wide
    // number -- INV-00042 for a bill the customer was told came from Pune --
    // and nothing downstream would notice. Branches get their series when they
    // are created, so this only fires if the row was removed under it.
    if (!allocated && config.branchId) {
      throw new NotFoundException(
        'That branch has no number series for this document type, so a ' +
          'number cannot be issued for it. Restore the branch\'s series ' +
          'before raising documents there.',
      );
    }

    if (allocated) {
      // The legacy counter is kept in step so that a rollback of the series
      // table -- or a tenant moved back to the fallback -- does not start
      // handing out numbers that already exist.
      if (config.counterField) {
        await tx.tenant.update({
          where: { id: tenantId },
          data: { [config.counterField]: allocated.counter },
        });
      }

      return {
        documentNumber: allocated.documentNumber,
        nextCounter: allocated.counter,
      };
    }
  }

  // Scheme 2: the legacy tenant counter.
  const existingCount = await delegate.count({ where: { tenantId } });
  let nextCounter = Math.max(currentCounter || 0, existingCount) + 1;

  const build = (counter: number) =>
    `${prefix}-${String(counter).padStart(5, '0')}`;

  let documentNumber = build(nextCounter);
  let collision = await delegate.findFirst({
    where: { tenantId, [numberField]: documentNumber },
    select: { id: true },
  });

  while (collision) {
    nextCounter += 1;
    documentNumber = build(nextCounter);
    collision = await delegate.findFirst({
      where: { tenantId, [numberField]: documentNumber },
      select: { id: true },
    });
  }

  if (config.counterField) {
    await tx.tenant.update({
      where: { id: tenantId },
      data: { [config.counterField]: nextCounter },
    });
  }

  return { documentNumber, nextCounter };
}

export interface ComputedLine {
  productId: string | null;
  name: string;
  description: string | null;
  qty: number;
  price: number;
  taxRate: number;
  taxAmount: number;
  discountRate: number;
  discountAmount: number;
  total: number;
  hsnCode: string | null;

  // ─── GST heads ────────────────────────────────────────────────────────────
  // A GST return needs the taxable value and each head per line, not one
  // blended `taxAmount`. These columns existed and nothing populated them, so
  // a return read off this data reported every supply as zero-rated.
  //
  // `taxableValue` is the line's value after discount and before tax, which is
  // what the HSN summary reports -- not `total`, which includes the tax.
  //
  // CGST + SGST + IGST always equals `taxAmount` exactly; the split is done by
  // `splitTax` in the engine, which gives the odd paisa to SGST rather than
  // rounding both halves up. See packages/billing-engine/src/gst.ts.
  taxableValue: number;
  cgstRate: number;
  cgstAmount: number;
  sgstRate: number;
  sgstAmount: number;
  igstRate: number;
  igstAmount: number;
  cessRate: number;
  cessAmount: number;
  uqc: string | null;

  // ─── Inventory dimensions ─────────────────────────────────────────────────
  // Which lot, unit and location this line moves. Carried through here rather
  // than zipped back onto the lines by index, because the computed lines are
  // 1:1 with the input items only as long as nobody filters them -- and the
  // GST heads above are the cautionary tale for what happens when a column
  // exists and the path that should fill it does not.
  //
  // Passed straight through: these are the user's facts about the goods, not
  // anything this function computes.
  warehouseId: string | null;
  batchNumber: string | null;
  serialNumber: string | null;
  expiryDate: Date | null;
}

/** The document-level GST facts the line split depends on. */
export interface DocumentGst {
  isInterState: boolean;
  placeOfSupply: string | null;
  supplyType: SupplyType;
  isExport: boolean;
  /**
   * Why `isInterState` is what it is. 'UNKNOWN' means the place of supply
   * could not be determined and intra-state was assumed, which a GSTR-1
   * generator must treat as unfiled rather than as a determination.
   */
  basis: 'EXPORT' | 'STATES_DIFFER' | 'STATES_MATCH' | 'UNKNOWN';
}

/** A party with the fields the place of supply is derived from. */
export interface GstParty {
  gstin?: string | null;
  stateCode?: string | null;
}

export interface ResolveDocumentGstArgs {
  tenant: GstParty | null | undefined;
  party: GstParty | null | undefined;
  placeOfSupply?: string | null;
  isExport?: boolean;
}

/**
 * Derives the document-level GST facts from the tenant, the other party and
 * whatever the request supplied.
 *
 * Done once per document, here, so no two services can disagree about whether
 * a supply was inter-state -- which would put the same sale in two different
 * GSTR-1 tables depending on which screen raised it.
 *
 * It returns in two steps on purpose. `isInterState` is needed *before* the
 * lines are costed, because it decides how each line's tax is split; the
 * supply type is needed *after*, because the B2C_LARGE threshold is a test on
 * the invoice value. So this returns the place, plus `withTotal` to finish the
 * job once the total is known -- which is cheaper and clearer than calling the
 * whole derivation twice with different arguments.
 */
export function resolveDocumentGst(args: ResolveDocumentGstArgs): Omit<
  DocumentGst,
  'supplyType'
> & {
  withTotal(totalAmount: number): DocumentGst;
} {
  const place = resolveSupplyPlace({
    supplierStateCode: args.tenant?.stateCode ?? null,
    supplierGstin: args.tenant?.gstin ?? null,
    placeOfSupply: args.placeOfSupply ?? null,
    recipientStateCode: args.party?.stateCode ?? null,
    recipientGstin: args.party?.gstin ?? null,
    isExport: args.isExport,
  });

  const base = {
    isInterState: place.isInterState,
    placeOfSupply: place.placeOfSupply,
    isExport: Boolean(args.isExport),
    basis: place.basis,
  };

  return {
    ...base,
    withTotal: (totalAmount: number): DocumentGst => ({
      ...base,
      supplyType: deriveSupplyType({
        recipientGstin: args.party?.gstin ?? null,
        isExport: args.isExport,
        isInterState: place.isInterState,
        totalAmount,
      }),
    }),
  };
}

export interface ComputedTotals {
  items: ComputedLine[];
  subTotal: number;
  taxAmount: number;
  discountAmount: number;
  /**
   * Difference between the rupee-rounded grand total and the exact
   * `subTotal + taxAmount`. Positive when rounded up, negative when rounded
   * down, 0 when the exact total was already whole rupees.
   *
   * Always holds: `totalAmount === subTotal + taxAmount + roundOff`.
   *
   * Under double-entry bookkeeping this difference has nowhere to go unless it
   * is recorded, so it is returned explicitly for the posting layer to book to
   * a Round Off ledger. See docs/ACCOUNTING_ROADMAP.md.
   */
  roundOff: number;
  totalAmount: number;
}

/**
 * Rounds a money value to paise (2dp), killing binary floating-point dust such
 * as 118.00000000000001 before it reaches a stored column or a sum.
 *
 * Interim home: moves to `packages/billing-engine` as part of the Decimal
 * migration (Phase 0), when amounts stop being `Float`.
 */
export function roundMoney(value: number): number {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

/**
 * Rounds a quantity to 4dp, matching the DECIMAL(18,4) quantity columns, so a
 * fractional unit such as 1.5 kg or 0.25 ltr survives unchanged.
 */
export function roundQuantity(value: number): number {
  return Math.round((Number(value) + Number.EPSILON) * 10000) / 10000;
}

/**
 * Line maths, identical to the invoice/purchase services: a per-line discount
 * percentage comes off the rate first, tax applies to the discounted amount.
 * `directDiscount` is an extra document-level amount, carried into the
 * discount total exactly as the purchase service carries it.
 */
export function computeDocumentTotals(
  items: any[],
  resolveProduct: (item: any) => any | null,
  directDiscount = 0,
  priceField: 'salesPrice' | 'purchasePrice' = 'salesPrice',
  /**
   * Whether the supply is inter-state, which decides IGST versus CGST+SGST.
   *
   * Defaults to false -- intra-state -- deliberately. Every live tenant is a
   * local trader and every historic document is intra-state, so the default
   * reproduces the existing figures rather than reclassifying them. Callers
   * that know better pass `resolveDocumentGst(...).isInterState`.
   */
  isInterState = false,
): ComputedTotals {
  let subTotal = 0;
  let taxAmount = 0;
  let discountAmount = Number(directDiscount) || 0;
  const computed: ComputedLine[] = [];

  for (const item of items) {
    const product = resolveProduct(item);

    const price = Number(item.price ?? product?.[priceField] ?? 0);
    const taxRate = Number(item.taxRate ?? product?.taxRate ?? 0);
    const discountRate = Number(item.discountRate ?? 0);
    // Quantities are DECIMAL(18,4) and may be fractional: Product.unit offers
    // KG and LTR, which an integer quantity made unusable. This used to be
    // Math.max(1, Math.round(qty)), which silently billed 1.5 kg as 2 and
    // rounded 0.25 up to 1. A missing or non-positive quantity still falls
    // back to 1, as it always did.
    const rawQty = Number(item.qty ?? 1);
    const qty =
      Number.isFinite(rawQty) && rawQty > 0 ? roundQuantity(rawQty) : 1;

    const rateAfterDiscount = price * (1 - discountRate / 100);
    // Each line is rounded to paise before it is summed, so a stored line's
    // `total` always equals what the document total was built from.
    const lineSubTotal = roundMoney(rateAfterDiscount * qty);
    const lineTax = roundMoney(lineSubTotal * (taxRate / 100));
    const lineDiscount = roundMoney(price * (discountRate / 100) * qty);

    // Cess, where a product carries one, is its own head at its own rate and
    // is never halved.
    const cessRate = Number(item.cessRate ?? product?.cessRate ?? 0);
    const lineCess = roundMoney(lineSubTotal * (cessRate / 100));

    const heads = splitTax({
      taxAmount: lineTax,
      taxRate,
      isInterState,
      cessAmount: lineCess,
      cessRate,
    });

    subTotal += lineSubTotal;
    taxAmount += lineTax;
    discountAmount += lineDiscount;

    computed.push({
      productId: product ? product.id : null,
      name: item.name || product?.name || 'Item',
      description: item.description?.trim() || null,
      qty,
      price,
      taxRate,
      taxAmount: lineTax,
      discountRate,
      discountAmount: lineDiscount,
      total: roundMoney(lineSubTotal + lineTax),
      hsnCode: item.hsnCode || product?.hsnCode || null,

      // `lineSubTotal` is the value after discount and before tax, which is
      // exactly the taxable value a GST return reports.
      taxableValue: lineSubTotal,
      cgstRate: Number(heads.cgstRate),
      cgstAmount: Number(heads.cgstAmount),
      sgstRate: Number(heads.sgstRate),
      sgstAmount: Number(heads.sgstAmount),
      igstRate: Number(heads.igstRate),
      igstAmount: Number(heads.igstAmount),
      cessRate: Number(heads.cessRate),
      cessAmount: Number(heads.cessAmount),
      // `Product.unit` is what the shopkeeper calls the unit; a GST return
      // needs the statutory code. This used to pass `unit` straight through,
      // so every kilogram line carried "KG" where the portal's HSN summary
      // requires "KGS". `toUqc` returns null for a unit it does not know
      // rather than guessing: a wrong UQC is filed and mismatches at the
      // buyer's end, a null is refused by the generator and fixed.
      uqc: toUqc(item.uqc) ?? toUqc(product?.unit) ?? null,

      // The lot, unit and location, straight from the caller. Trimmed to null
      // so that an empty box in the form does not become an empty-string
      // batch number -- which would look like a real lot in every grouping
      // and match nothing.
      warehouseId: blankToNull(item.warehouseId),
      batchNumber: blankToNull(item.batchNumber),
      serialNumber: blankToNull(item.serialNumber),
      expiryDate: item.expiryDate ? new Date(item.expiryDate) : null,
    });
  }

  subTotal = roundMoney(subTotal);
  taxAmount = roundMoney(taxAmount);
  discountAmount = roundMoney(discountAmount);

  // The grand total is rounded to the nearest rupee -- Indian invoicing
  // convention, and previously done only in the invoice service, which is why
  // a sales order converted to an invoice could shift by up to 50 paise. It
  // now happens here, once, for every document type.
  const exactTotal = roundMoney(subTotal + taxAmount);
  const totalAmount = Math.round(exactTotal);
  const roundOff = roundMoney(totalAmount - exactTotal);

  return {
    items: computed,
    subTotal,
    taxAmount,
    discountAmount,
    roundOff,
    totalAmount,
  };
}

/**
 * Fetches every product referenced by a document's lines in one query, keyed
 * by id, for `computeDocumentTotals`'s synchronous `resolveProduct` callback.
 * Replaces the per-line `findFirst` the invoice and purchase services used to
 * run inside their write transaction (one query per line, N+1).
 */
/** '' and '   ' are not values. Used for the inventory dimensions. */
function blankToNull(value: unknown): string | null {
  const text = String(value ?? '').trim();
  return text === '' ? null : text;
}

export async function loadProductMap(
  tx: any,
  tenantId: string,
  items: any[],
): Promise<Map<string, any>> {
  const ids = Array.from(
    new Set(
      (items || [])
        .map((item) => String(item?.productId || '').trim())
        .filter((id) => id !== ''),
    ),
  );

  if (ids.length === 0) return new Map<string, any>();

  const products = await tx.product.findMany({
    where: { id: { in: ids }, tenantId, deletedAt: null },
  });

  return new Map<string, any>(products.map((p: any) => [p.id, p]));
}

/**
 * Random, unguessable token for a public document link (/doc?s=<token>).
 * Same scheme as the invoice share token.
 */
export function newShareToken(): string {
  return crypto.randomBytes(16).toString('base64url');
}

/**
 * Returns a document's public share token, creating one on first use so
 * documents made before sharing existed can still be shared.
 */
export async function ensureShareToken(
  delegate: {
    findFirst: (args: any) => Promise<any>;
    update: (args: any) => Promise<any>;
  },
  tenantId: string,
  id: string,
  notFoundMessage: string,
): Promise<{ shareToken: string }> {
  const doc = await delegate.findFirst({
    where: { id, tenantId, deletedAt: null },
    select: { id: true, shareToken: true },
  });

  if (!doc) {
    throw new NotFoundException(notFoundMessage);
  }

  if (doc.shareToken) return { shareToken: doc.shareToken };

  const updated = await delegate.update({
    where: { id: doc.id },
    data: { shareToken: newShareToken() },
    select: { shareToken: true },
  });

  return { shareToken: updated.shareToken };
}
