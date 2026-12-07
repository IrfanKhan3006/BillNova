import * as crypto from 'crypto';
import { NotFoundException } from '@nestjs/common';
import type { NumberedDocumentType } from '@billnova/billing-engine';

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
  /** Tenant column holding the counter, e.g. 'quotationCounter' */
  counterField: string;
  prefix: string;
  currentCounter: number;
  /**
   * The `number_series` document type to draw from, when the tenant has been
   * seeded. Omitted means series allocation is skipped entirely and the legacy
   * counter is used -- which is how a caller opts out rather than silently
   * getting the wrong series.
   */
  seriesType?: NumberedDocumentType;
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
    );

    if (allocated) {
      // The legacy counter is kept in step so that a rollback of the series
      // table -- or a tenant moved back to the fallback -- does not start
      // handing out numbers that already exist.
      await tx.tenant.update({
        where: { id: tenantId },
        data: { [config.counterField]: allocated.counter },
      });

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

  await tx.tenant.update({
    where: { id: tenantId },
    data: { [config.counterField]: nextCounter },
  });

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
