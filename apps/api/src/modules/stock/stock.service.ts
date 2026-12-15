import { BadRequestException, Injectable } from '@nestjs/common';

import {
  Decimal,
  StockDirection,
  StockMovementType,
  StockSourceType,
  TrackingPolicy,
  allocateIssue,
  batchesOnHand,
  expiryBuckets,
  onHand,
  onHandAsOn,
  onHandByProduct,
  quantitiesEqual,
  signedQuantity,
  reorderStatus,
  toAmount,
  toQuantity,
  trackingProblems,
  valueStock,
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

    // WHY A MOVEMENT FALLS BACK TO THE DEFAULT WAREHOUSE
    //
    // A sale whose line names no warehouse used to be written unlocated, and
    // dev showed what that costs: selling 10 units of a batch held in Main
    // Godown produced a *third* row for that batch at no location, holding
    // -10. The batch total stayed right, the per-warehouse figures did not,
    // and a picking list would have shown stock in a godown that no longer
    // had it.
    //
    // Resolved once per call rather than per line. A tenant with no
    // warehouses at all still gets null, which is correct -- that is the
    // single-location business the warehouse feature is optional for.
    const fallbackWarehouseId = lines.some((l) => !l.warehouseId)
      ? (
          await tx.warehouse.findFirst({
            where: {
              tenantId,
              deletedAt: null,
              isActive: true,
              isDefault: true,
            },
            select: { id: true },
          })
        )?.id ?? null
      : null;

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
          warehouseId: line.warehouseId ?? fallbackWarehouseId,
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

    // WHY THE OPENING QUANTITY IS THE GAP AND NOT THE COUNTER
    //
    // This used to seed `product.stock` wholesale, which was right on the day
    // it was written -- before F3, no movements existed, so the counter *was*
    // the opening balance. It is wrong now. Every sale and purchase since F3
    // shipped has appended a movement and incremented the counter, so seeding
    // the counter would count those movements twice and overstate stock by
    // however much has traded since.
    //
    // The opening balance is therefore what the counter holds that the ledger
    // cannot explain: `cached - sum(movements)`. On a tenant with no
    // movements that is the counter, exactly as before; on a tenant that has
    // been trading it is the pre-ledger history and nothing else. Seeding it
    // makes the two agree by construction, which is the only thing this
    // method is for.
    const sums = await tx.stockMovement.groupBy({
      by: ['productId'],
      where: { tenantId, productId: { in: products.map((p: any) => p.id) } },
      _sum: { quantity: true },
    });
    const ledgerByProduct = new Map<string, any>(
      sums.map((row: any) => [row.productId, toQuantity(row._sum.quantity ?? 0)]),
    );

    let seeded = 0;
    let unexplainedShortfalls = 0;

    for (const product of products) {
      if (alreadySeeded.has(product.id)) continue;

      const cached = toQuantity(product.stock);
      const ledger = ledgerByProduct.get(product.id) ?? toQuantity(0);
      const quantity = toQuantity(cached.minus(ledger));

      // Nothing unexplained: the ledger already accounts for the counter.
      if (quantity.isZero()) continue;

      // A negative gap is not an opening balance. It means the counter was
      // decremented for something never received -- usually a service left
      // marked stockable. "Opening -1" would assert the business began owing
      // a unit it never had, in the one table that is never corrected. Left
      // for a human to decide: mark it a service, or record the purchases.
      if (quantity.isNegative()) {
        unexplainedShortfalls += 1;
        continue;
      }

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

    return { products: products.length, seeded, unexplainedShortfalls };
  }

  /**
   * The tracking policy for a product, as the engine wants it.
   *
   * Defaults to no tracking for anything unrecognised, because a product row
   * written before these columns existed has `trackingMode` 'NONE' and that
   * is the honest answer for it.
   */
  policyFor(product: any): TrackingPolicy {
    const mode = String(product?.trackingMode ?? 'NONE').toUpperCase();
    return {
      mode: mode === 'BATCH' || mode === 'SERIAL' ? mode : 'NONE',
      tracksExpiry: Boolean(product?.tracksExpiry),
    };
  }

  /**
   * Refuses a document whose lines do not carry what their products require.
   *
   * WHY THIS REFUSES RATHER THAN WARNS
   *
   * A batch-tracked line saved without a batch number is a row that can never
   * be traced back to a lot. There is no later migration that can recover
   * what the batch was -- the information only existed in the moment someone
   * was looking at the goods. A recall, an expiry write-off and a drug
   * inspector's register all become impossible for that line, permanently.
   * So this is the one stock rule that blocks a save.
   *
   * Services are named in the message because a user who sells both tracked
   * and untracked products needs to know which line to fix.
   */
  assertTrackingSatisfied(
    products: Map<string, any>,
    lines: StockLine[],
  ): void {
    const problems: string[] = [];

    for (const [index, line] of lines.entries()) {
      const id = String(line.productId ?? '').trim();
      if (!id) continue;

      const product = products.get(id);
      // A service has no stock, so it has nothing to track.
      if (!product || product.isService) continue;

      const found = trackingProblems(this.policyFor(product), {
        quantity: toQuantity(line.qty ?? 0),
        batchNumber: line.batchNumber,
        serialNumber: line.serialNumber,
        expiryDate: line.expiryDate,
      });

      for (const problem of found) {
        problems.push(`Line ${index + 1} (${product.name}): ${problem}`);
      }
    }

    if (problems.length > 0) throw new BadRequestException(problems.join(' '));
  }

  /** Every movement for one product, oldest first, for the lot derivations. */
  private async movementsFor(
    tenantId: string,
    productId: string,
    tx: Db = this.prisma,
  ) {
    const rows = await tx.stockMovement.findMany({
      where: { tenantId, productId },
      orderBy: { date: 'asc' },
    });

    return rows.map((m: any) => ({
      productId: m.productId,
      quantity: toQuantity(m.quantity),
      rate: toAmount(m.rate),
      type: m.type,
      sourceType: m.sourceType,
      sourceId: m.sourceId,
      date: m.date,
      warehouseId: m.warehouseId,
      batchNumber: m.batchNumber,
      serialNumber: m.serialNumber,
      expiryDate: m.expiryDate,
    }));
  }

  /** The lots of one product that still hold stock, soonest expiry first. */
  async lotsForProduct(tenantId: string, productId: string) {
    return batchesOnHand(await this.movementsFor(tenantId, productId));
  }

  /**
   * Which lots an issue should come out of. Suggests; does not reserve.
   *
   * Nothing is locked, because a suggestion that held stock would need
   * releasing when a half-finished bill was abandoned, and an abandoned bill
   * is the normal case. Two users billing the same last unit is a real race,
   * and it shows up as a negative lot, which the lot report surfaces.
   */
  async suggestAllocation(
    tenantId: string,
    productId: string,
    required: number | string,
    options: { warehouseId?: string | null; asOn?: Date } = {},
  ) {
    const lots = await this.lotsForProduct(tenantId, productId);
    return allocateIssue(lots, required, options);
  }

  /** What the stock of one product is worth. */
  async valueProduct(
    tenantId: string,
    productId: string,
    method: 'FIFO' | 'WEIGHTED_AVERAGE' = 'FIFO',
  ) {
    return valueStock(await this.movementsFor(tenantId, productId), method);
  }

  /** Lots of one product, grouped by how close they are to expiring. */
  async expiryForProduct(
    tenantId: string,
    productId: string,
    asOn: Date = new Date(),
  ) {
    return expiryBuckets(await this.lotsForProduct(tenantId, productId), asOn);
  }

  /** Reorder status for one product, counting what is already on order. */
  async reorderForProduct(tenantId: string, productId: string) {
    const [product, onOrder] = await Promise.all([
      this.prisma.product.findFirst({
        where: { id: productId, tenantId, deletedAt: null },
      }),
      this.quantityOnOrder(tenantId, productId),
    ]);
    if (!product) return null;

    return reorderStatus({
      onHand: await this.onHandForProduct(tenantId, productId),
      reorderLevel: product.reorderLevel,
      reorderQuantity: product.reorderQuantity,
      onOrder,
    });
  }

  /**
   * How much of a product is on an open purchase order.
   *
   * Counted so a reorder alert does not fire for stock that has already been
   * ordered -- an alert repeated every day for an order placed last week is
   * one the user learns to ignore, taking the real alerts with it.
   */
  async quantityOnOrder(tenantId: string, productId: string): Promise<Decimal> {
    const rows = await this.prisma.purchaseOrderItem.findMany({
      where: {
        productId,
        purchaseOrder: {
          tenantId,
          deletedAt: null,
          // Placed and not yet fully received. A DRAFT order is excluded:
          // nobody has promised to send it, so it is not incoming stock.
          //
          // A PARTIALLY_RECEIVED order is counted in full, which over-counts
          // by whatever has already arrived. Said plainly rather than hidden:
          // the effect is that a reorder alert can stay quiet slightly longer
          // than it should on a part-delivered order. Fixing it properly
          // needs a received-quantity column on the order line, which does
          // not exist; over-counting is the safer of the two errors, since
          // the alternative double-counts stock that is both on the shelf and
          // on the order.
          status: { in: ['SENT', 'APPROVED', 'PARTIALLY_RECEIVED'] },
        },
      },
      select: { qty: true },
    });

    return rows.reduce<Decimal>(
      (total, r: any) => toQuantity(total.plus(toQuantity(r.qty))),
      toQuantity(0),
    );
  }
}

