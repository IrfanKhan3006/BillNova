import { Injectable } from '@nestjs/common';

import {
  Decimal,
  StockDirection,
  StockMovementType,
  StockSourceType,
  onHand,
  onHandAsOn,
  onHandByProduct,
  quantitiesEqual,
  signedQuantity,
  toAmount,
  toQuantity,
} from '@billnova/billing-engine';

import { PrismaService } from '../../database/prisma.service';

/**
 * The stock ledger.
 *
 * `Product.stock` used to be the only record of inventory: one column,
 * overwritten in place as bills were saved. This service makes the ledger the
 * record instead -- every change to stock appends a `StockMovement` -- and
 * keeps `Product.stock` as a *derived cache*, because the product list, the
 * billing form and the reports all read it and none of them should have to
 * change for F3 to land.
 *
 * The derivations themselves live in `packages/billing-engine/src/stock.ts`,
 * pure and database-free, so they are tested without a connection. This class
 * is only the persistence around them.
 *
 * Every write method takes a `tx`, because stock must move inside the same
 * transaction as the document that moved it -- the bill and its movements
 * commit together or neither does.
 *
 * See docs/ACCOUNTING_ROADMAP.md section 3 (F3).
 */

/** A line of a document, as the services already have it in hand. */
export interface StockLine {
  productId?: string | null;
  qty?: Decimal | number | string | null;
  /** Per-unit value. Cost price inward, selling price outward. */
  price?: Decimal | number | string | null;
  /** The source document's line id, where it is known. */
  sourceItemId?: string | null;
  warehouseId?: string | null;
  batchNumber?: string | null;
  serialNumber?: string | null;
  expiryDate?: Date | null;
}

export interface RecordMovementsArgs {
  tenantId: string;
  lines: StockLine[];
  /** Why stock moved. */
  type: StockMovementType;
  /** Which way. The sign is derived from this and never passed in. */
  direction: StockDirection;
  /** The document that caused it. Never optional. */
  sourceType: StockSourceType;
  sourceId: string;
  /** The document's own date, not `now()`. As-on-date stock reads it. */
  date?: Date | null;
  narration?: string | null;
  createdById?: string | null;
  /**
   * Products that are services, and tenants that do not track inventory, are
   * skipped -- exactly as the counter-based code did. Pass the tenant so the
   * callers keep one place to make that decision.
   */
  trackInventory: boolean;
  /**
   * Resolved products, keyed by id, as `loadProductMap` already returns them.
   * Avoids re-reading inside the write transaction.
   */
  products: Map<string, { id: string; isService?: boolean | null }>;
}

/** What a Prisma client looks like for the writes here: `tx` or the service. */
type Db = any;

@Injectable()
export class StockService {
  constructor(private prisma: PrismaService) {}

  /**
   * Appends one movement per stockable line, and brings the cached
   * `Product.stock` along with it.
   *
   * Returns the movements written, so a caller can assert on them.
   */
  async recordMovements(tx: Db, args: RecordMovementsArgs) {
    const {
      tenantId,
      lines,
      type,
      direction,
      sourceType,
      sourceId,
      date,
      narration,
      createdById,
      trackInventory,
      products,
    } = args;

    if (!trackInventory) return [];

    const movedAt = date ? new Date(date) : new Date();
    const written: any[] = [];

    for (const line of lines) {
      const productId = line.productId ? String(line.productId) : '';
      const product = productId ? products.get(productId) : undefined;

      // Services hold no stock, and a line with no product (a free-text
      // charge) has nothing to move. Both were skipped before; still are.
      if (!product || product.isService) continue;

      const quantity = signedQuantity(line.qty ?? 0, direction);
      if (quantity.isZero()) continue;

      const movement = await tx.stockMovement.create({
        data: {
          tenantId,
          productId: product.id,
          warehouseId: line.warehouseId ?? null,
          quantity,
          // The rate is a value, never a sign: a negative price would make a
          // negative valuation out of an ordinary outward movement.
          rate: toAmount(line.price ?? 0).abs(),
          type,
          sourceType,
          sourceId,
          sourceItemId: line.sourceItemId ?? null,
          batchNumber: line.batchNumber ?? null,
          serialNumber: line.serialNumber ?? null,
          expiryDate: line.expiryDate ?? null,
          date: movedAt,
          narration: narration ?? null,
          createdById: createdById ?? null,
        },
      });

      written.push(movement);

      // The cache follows the ledger. `increment` with a signed quantity does
      // both directions, so there is one code path and no chance of the cache
      // moving the opposite way to the movement that caused it.
      await tx.product.update({
        where: { id: product.id },
        data: { stock: { increment: quantity } },
      });
    }

    return written;
  }

  /**
   * The movements a document caused. This is what makes a document's effect
   * on stock checkable rather than remembered -- see `hasMoved`.
   */
  async movementsForSource(
    tenantId: string,
    sourceType: StockSourceType,
    sourceId: string,
    tx: Db = this.prisma,
  ) {
    return tx.stockMovement.findMany({
      where: { tenantId, sourceType, sourceId },
      orderBy: { createdAt: 'asc' },
    });
  }

  /**
   * Whether this document has already moved stock.
   *
   * The structural answer to the double-deduction the `skipStockMovement`
   * flag guards against: instead of one service telling another what happened,
   * the ledger is asked.
   */
  async hasMoved(
    tenantId: string,
    sourceType: StockSourceType,
    sourceId: string,
    tx: Db = this.prisma,
  ): Promise<boolean> {
    const count = await tx.stockMovement.count({
      where: { tenantId, sourceType, sourceId },
    });
    return count > 0;
  }

  /**
   * Reverses everything a document did to stock, by appending the opposite of
   * each movement. Nothing is updated or deleted -- the original rows stay, so
   * the history still shows that the goods went out and came back.
   */
  async reverseSource(
    tx: Db,
    tenantId: string,
    sourceType: StockSourceType,
    sourceId: string,
    narration?: string,
  ) {
    const movements = await this.movementsForSource(
      tenantId,
      sourceType,
      sourceId,
      tx,
    );

    const written: any[] = [];

    for (const m of movements) {
      if (m.type === 'REVERSAL') continue;

      const quantity = toQuantity(m.quantity).negated();

      written.push(
        await tx.stockMovement.create({
          data: {
            tenantId,
            productId: m.productId,
            warehouseId: m.warehouseId,
            quantity,
            rate: m.rate,
            type: 'REVERSAL',
            sourceType,
            sourceId,
            sourceItemId: m.sourceItemId,
            batchNumber: m.batchNumber,
            serialNumber: m.serialNumber,
            expiryDate: m.expiryDate,
            date: new Date(),
            narration: narration ?? 'Reversal',
          },
        }),
      );

      await tx.product.update({
        where: { id: m.productId },
        data: { stock: { increment: quantity } },
      });
    }

    return written;
  }

  /** On-hand for one product, derived from the ledger rather than the cache. */
  async onHandForProduct(
    tenantId: string,
    productId: string,
    tx: Db = this.prisma,
  ): Promise<Decimal> {
    const movements = await tx.stockMovement.findMany({
      where: { tenantId, productId },
      select: { quantity: true },
    });

    return onHand(movements);
  }

  /**
   * As-on-date stock: what was on hand at the close of a given day. The
   * question the counter could never answer, and the one a Balance Sheet
   * needs.
   */
  async onHandAsOnDate(
    tenantId: string,
    productId: string,
    asOn: Date,
    tx: Db = this.prisma,
  ): Promise<Decimal> {
    const movements = await tx.stockMovement.findMany({
      where: { tenantId, productId },
      select: { quantity: true, date: true },
    });

    return onHandAsOn(movements, asOn);
  }

  /**
   * Rebuilds the `Product.stock` cache from the ledger.
   *
   * This is both the repair tool and the reconciliation report: it returns
   * every product whose cache disagreed with the movements, which should be
   * the empty list in steady state.
   */
  async recomputeOnHand(
    tenantId: string,
    productId?: string,
    tx: Db = this.prisma,
  ) {
    const products = await tx.product.findMany({
      where: {
        tenantId,
        deletedAt: null,
        isService: false,
        ...(productId ? { id: productId } : {}),
      },
      select: { id: true, name: true, stock: true },
    });

    const movements = await tx.stockMovement.findMany({
      where: { tenantId, ...(productId ? { productId } : {}) },
      select: { productId: true, quantity: true },
    });

    const derived = onHandByProduct(movements);
    const corrected: {
      productId: string;
      name: string;
      cached: Decimal;
      derived: Decimal;
    }[] = [];

    for (const product of products) {
      const fromLedger = derived.get(product.id) ?? toQuantity(0);

      if (quantitiesEqual(product.stock, fromLedger)) continue;

      corrected.push({
        productId: product.id,
        name: product.name,
        cached: toQuantity(product.stock),
        derived: fromLedger,
      });

      await tx.product.update({
        where: { id: product.id },
        data: { stock: fromLedger },
      });
    }

    return { checked: products.length, corrected };
  }

  /**
   * Gives existing data a baseline.
   *
   * Every product that predates this table has a cached `stock` but no
   * movements, so its derived on-hand would be zero. This writes one OPENING
   * movement per such product for exactly the cached figure, which makes the
   * ledger and the cache agree from the first day without moving a single
   * user-visible number.
   *
   * Idempotent: a product that already has an OPENING movement is skipped, so
   * this is safe to re-run.
   */
  async seedOpeningBalances(
    tenantId: string,
    tx: Db = this.prisma,
    asOn: Date = new Date(),
  ) {
    const products = await tx.product.findMany({
      where: { tenantId, deletedAt: null, isService: false },
      select: { id: true, stock: true, purchasePrice: true },
    });

    const existing = await tx.stockMovement.findMany({
      where: { tenantId, type: 'OPENING' },
      select: { productId: true },
    });
    const alreadySeeded = new Set<string>(
      existing.map((m: { productId: string }) => m.productId),
    );

    let seeded = 0;

    for (const product of products) {
      if (alreadySeeded.has(product.id)) continue;

      const quantity = toQuantity(product.stock);
      if (quantity.isZero()) continue;

      await tx.stockMovement.create({
        data: {
          tenantId,
          productId: product.id,
          quantity,
          rate: toAmount(product.purchasePrice ?? 0).abs(),
          type: 'OPENING',
          // Its own id is the attribution: there is no document behind an
          // opening balance, and `sourceId` is never null.
          sourceType: 'OPENING_BALANCE',
          sourceId: product.id,
          date: asOn,
          narration: 'Opening stock, from the pre-ledger counter',
        },
      });

      seeded += 1;
    }

    return { products: products.length, seeded };
  }
}
