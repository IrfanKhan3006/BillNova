import { Injectable } from '@nestjs/common';
import {
  batchesOnHand,
  expiryBuckets,
  reorderStatus,
  toAmount,
  toQuantity,
  valueStock,
} from '@billnova/billing-engine';

import { PrismaService } from '../../database/prisma.service';

/**
 * The stock reports a counter could never produce (roadmap Phase 3).
 *
 * All four read the same append-only movement rows and derive different
 * questions from them. None of them stores a figure, so none of them can
 * disagree with the stock ledger or with each other -- which is the whole
 * point of having made stock a ledger in Phase 0.
 *
 * ONE QUERY, NOT ONE PER PRODUCT
 *
 * Each report loads every movement for the tenant once and groups in memory.
 * A per-product query would be N+1 across a catalogue of thousands, and these
 * are reports a user runs while looking at a page.
 */
@Injectable()
export class StockReportsService {
  constructor(private prisma: PrismaService) {}

  /** Movements for the whole tenant, grouped by product, oldest first. */
  private async movementsByProduct(tenantId: string, asOn?: Date) {
    const rows = await this.prisma.stockMovement.findMany({
      where: {
        tenantId,
        ...(asOn ? { date: { lte: asOn } } : {}),
      },
      orderBy: { date: 'asc' },
    });

    const byProduct = new Map<string, any[]>();

    for (const m of rows) {
      const list = byProduct.get(m.productId) ?? [];
      list.push({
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
      });
      byProduct.set(m.productId, list);
    }

    return byProduct;
  }

  private async stockableProducts(tenantId: string) {
    return this.prisma.product.findMany({
      where: { tenantId, deletedAt: null, isService: false },
      orderBy: { name: 'asc' },
    });
  }

  /**
   * What the stock is worth, per product and in total.
   *
   * FIFO by default, because that is what AS 2 and Ind AS 2 expect and what
   * an auditor looks for. The method is reported alongside the figure: a
   * valuation without its method named is not a valuation.
   */
  async valuation(
    tenantId: string,
    options: { method?: 'FIFO' | 'WEIGHTED_AVERAGE'; asOn?: string } = {},
  ) {
    const method = options.method === 'WEIGHTED_AVERAGE' ? 'WEIGHTED_AVERAGE' : 'FIFO';
    const asOn = options.asOn ? new Date(options.asOn) : undefined;

    const [products, byProduct] = await Promise.all([
      this.stockableProducts(tenantId),
      this.movementsByProduct(tenantId, asOn),
    ]);

    const rows = products
      .map((p) => {
        const v = valueStock(byProduct.get(p.id) ?? [], method);
        return {
          productId: p.id,
          name: p.name,
          sku: p.sku,
          unit: p.unit,
          quantity: Number(v.quantity),
          rate: Number(v.rate),
          value: Number(v.value),
          /**
           * The cached counter, shown next to the derived figure. If these
           * ever differ, something wrote `Product.stock` without appending a
           * movement, and this report is where that shows up.
           */
          cachedStock: Number(p.stock),
          agrees: Number(p.stock) === Number(v.quantity),
        };
      })
      .filter((r) => r.quantity !== 0 || r.value !== 0);

    return {
      method,
      asOn: asOn ?? null,
      rows,
      totalQuantity: rows.reduce((t, r) => t + r.quantity, 0),
      totalValue: Number(rows.reduce((t, r) => t + r.value, 0).toFixed(2)),
      /**
       * Products whose cache disagrees with the ledger. Surfaced rather than
       * quietly corrected: a silent fix would hide whatever wrote the counter
       * behind the ledger's back.
       */
      drifting: rows.filter((r) => !r.agrees).map((r) => r.name),
      note:
        'Valued at cost. An outward movement carries the price it sold at, ' +
        'which is the right figure for revenue and the wrong one for stock; ' +
        'only inward movements set cost here.',
    };
  }

  /** Every lot still holding stock, soonest expiry first. */
  async lots(tenantId: string, productId?: string) {
    const [products, byProduct] = await Promise.all([
      this.stockableProducts(tenantId),
      this.movementsByProduct(tenantId),
    ]);

    const warehouses = await this.prisma.warehouse.findMany({
      where: { tenantId },
      select: { id: true, name: true },
    });
    const warehouseName = new Map(warehouses.map((w) => [w.id, w.name]));

    const rows: any[] = [];

    for (const p of products) {
      if (productId && p.id !== productId) continue;

      for (const lot of batchesOnHand(byProduct.get(p.id) ?? [])) {
        rows.push({
          productId: p.id,
          product: p.name,
          unit: p.unit,
          batchNumber: lot.batchNumber,
          expiryDate: lot.expiryDate,
          warehouseId: lot.warehouseId,
          warehouse: lot.warehouseId
            ? (warehouseName.get(lot.warehouseId) ?? null)
            : null,
          quantity: Number(lot.quantity),
          rate: Number(lot.rate),
          value: Number((Number(lot.quantity) * Number(lot.rate)).toFixed(2)),
          /**
           * A lot that has gone negative means something was issued that was
           * never received. Flagged, not hidden -- it is an error, and the
           * only place it is visible.
           */
          negative: Number(lot.quantity) < 0,
        });
      }
    }

    return { rows, negativeLots: rows.filter((r) => r.negative).length };
  }

  /**
   * Stock by how close it is to expiring.
   *
   * Only products that actually track expiry are included: a report listing
   * every phone charger under "No expiry" is a report nobody reads twice.
   */
  async expiry(tenantId: string, asOn?: string) {
    const when = asOn ? new Date(asOn) : new Date();

    const [products, byProduct] = await Promise.all([
      this.stockableProducts(tenantId),
      this.movementsByProduct(tenantId),
    ]);

    const tracked = products.filter((p) => p.tracksExpiry);

    const perProduct = tracked
      .map((p) => {
        const lots = batchesOnHand(byProduct.get(p.id) ?? []);
        const buckets = expiryBuckets(lots, when);
        return {
          productId: p.id,
          product: p.name,
          unit: p.unit,
          buckets: buckets.map((b) => ({
            label: b.label,
            quantity: Number(b.quantity),
            value: Number(b.value),
            lots: b.lots.map((l) => ({
              batchNumber: l.batchNumber,
              expiryDate: l.expiryDate,
              quantity: Number(l.quantity),
            })),
          })),
          expired: Number(buckets[0].quantity),
          expiredValue: Number(buckets[0].value),
        };
      })
      .filter((r) => r.buckets.some((b) => b.quantity !== 0));

    return {
      asOn: when,
      products: perProduct,
      expiredValue: Number(
        perProduct.reduce((t, r) => t + r.expiredValue, 0).toFixed(2),
      ),
      trackedProducts: tracked.length,
      note:
        tracked.length === 0
          ? 'No product is set to track expiry, so there is nothing to report. ' +
            'Switch it on for the products that perish.'
          : 'Expired stock is already a loss, and in a regulated trade a ' +
            'liability. It is listed separately from stock that is merely ' +
            'close to expiring.',
    };
  }

  /**
   * What needs reordering.
   *
   * Counts what is already on an open purchase order, so an order placed last
   * week does not generate the same alert every day until it arrives -- an
   * alert that repeats is an alert that gets ignored, taking the real ones
   * with it.
   */
  async reorder(tenantId: string) {
    const products = await this.prisma.product.findMany({
      where: {
        tenantId,
        deletedAt: null,
        isService: false,
        reorderLevel: { not: null },
      },
      orderBy: { name: 'asc' },
    });

    if (products.length === 0) {
      return {
        rows: [],
        note:
          'No product has a reorder level set, so nothing can be alerted on. ' +
          'Set one on the products you cannot afford to run out of.',
      };
    }

    // On-hand and on-order for all of them, in two queries rather than 2N.
    const [onHandRows, onOrderRows] = await Promise.all([
      this.prisma.stockMovement.groupBy({
        by: ['productId'],
        where: { tenantId, productId: { in: products.map((p) => p.id) } },
        _sum: { quantity: true },
      }),
      this.prisma.purchaseOrderItem.groupBy({
        by: ['productId'],
        where: {
          productId: { in: products.map((p) => p.id) },
          purchaseOrder: {
            tenantId,
            deletedAt: null,
            status: { in: ['SENT', 'APPROVED', 'PARTIALLY_RECEIVED'] },
          },
        },
        _sum: { qty: true },
      }),
    ]);

    const onHand = new Map(
      onHandRows.map((r) => [r.productId, Number(r._sum.quantity ?? 0)]),
    );
    const onOrder = new Map(
      onOrderRows.map((r) => [r.productId, Number(r._sum.qty ?? 0)]),
    );

    const rows = products
      .map((p) => {
        const have = onHand.get(p.id) ?? 0;
        const ordered = onOrder.get(p.id) ?? 0;
        const status = reorderStatus({
          onHand: have,
          reorderLevel: p.reorderLevel,
          reorderQuantity: p.reorderQuantity,
          onOrder: ordered,
        });

        return {
          productId: p.id,
          product: p.name,
          sku: p.sku,
          unit: p.unit,
          onHand: have,
          onOrder: ordered,
          reorderLevel: Number(p.reorderLevel ?? 0),
          needsReorder: status.needsReorder,
          shortBy: Number(status.shortBy),
          suggestedOrder: Number(status.suggestedOrder),
        };
      })
      .filter((r) => r.needsReorder);

    return {
      rows,
      note:
        'Stock already on an open purchase order is counted, so an order ' +
        'placed last week does not keep raising the same alert.',
    };
  }
}
