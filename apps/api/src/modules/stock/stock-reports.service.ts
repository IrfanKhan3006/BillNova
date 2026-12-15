import { Injectable } from '@nestjs/common';
import {
  ageStock,
  endOfUtcDay,
  batchesOnHand,
  expiryBuckets,
  slowMoving,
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
    // End of day, not midnight: see `endOfUtcDay`. A valuation as at a date
    // must include that date's own movements.
    const asOn = options.asOn ? endOfUtcDay(new Date(options.asOn)) : undefined;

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
    const when = asOn ? endOfUtcDay(new Date(asOn)) : new Date();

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
   * How long the stock on hand has been sitting, and what the slow part of it
   * is worth.
   *
   * Derived from the same FIFO layers as the valuation -- deliberately, so
   * that the two reports can never disagree about what is on hand. The
   * tempting shortcut, ageing by `max(date)` of a product's movements, answers
   * a different question: it calls a line bought weekly for three years three
   * days old, and calls a dead line fresh the moment anyone touches it.
   *
   * The bands are returned per product and summed across the tenant, and
   * `slowMoving` ranks products by the *value* stuck beyond the threshold
   * rather than by age, because that is the figure a buyer can act on in an
   * afternoon.
   */
  async ageing(
    tenantId: string,
    options: { asOn?: string; beyondDays?: number; bands?: number[] } = {},
  ) {
    const when = options.asOn ? endOfUtcDay(new Date(options.asOn)) : new Date();
    const beyondDays = options.beyondDays ?? 90;
    const bands = options.bands?.length ? options.bands : [30, 60, 90, 180];

    const [products, byProduct] = await Promise.all([
      this.stockableProducts(tenantId),
      // Movements after the as-on date are excluded rather than aged to zero:
      // asking what stock looked like on 31 March must not be answered with
      // April's purchases sitting in the freshest band.
      this.movementsByProduct(tenantId, when),
    ]);

    const aged = products.map((p) => ({
      product: p,
      ageing: ageStock(
        valueStock(byProduct.get(p.id) ?? [], 'FIFO').layers,
        when,
        bands,
      ),
    }));

    const rows = aged
      .map(({ product, ageing }) => ({
        productId: product.id,
        product: product.name,
        sku: product.sku,
        unit: product.unit,
        quantity: Number(ageing.quantity),
        value: Number(ageing.value),
        oldestDays: ageing.oldestDays,
        averageDays: ageing.averageDays,
        openingQuantity: Number(ageing.opening.quantity),
        openingValue: Number(ageing.opening.value),
        buckets: ageing.buckets.map((b) => ({
          label: b.label,
          fromDays: b.fromDays,
          toDays: b.toDays,
          quantity: Number(b.quantity),
          value: Number(b.value),
        })),
      }))
      .filter((r) => r.quantity !== 0 || r.value !== 0);

    // Totals per band across the tenant, in the same order as a row's own
    // bands, so the summary and the detail line up column for column.
    const totals = (rows[0]?.buckets ?? []).map((b, i) => ({
      label: b.label,
      fromDays: b.fromDays,
      toDays: b.toDays,
      quantity: Number(
        rows.reduce((t, r) => t + r.buckets[i].quantity, 0).toFixed(4),
      ),
      value: Number(rows.reduce((t, r) => t + r.buckets[i].value, 0).toFixed(2)),
    }));

    const slow = slowMoving(
      aged.map(({ product, ageing }) => ({ productId: product.id, ageing })),
      beyondDays,
    ).map((r) => {
      const product = products.find((p) => p.id === r.productId)!;
      return {
        productId: r.productId,
        product: product.name,
        unit: product.unit,
        quantity: Number(r.quantity),
        value: Number(r.value),
        oldestDays: r.oldestDays,
        averageDays: r.averageDays,
      };
    });

    const totalValue = Number(rows.reduce((t, r) => t + r.value, 0).toFixed(2));
    const openingValue = Number(
      rows.reduce((t, r) => t + r.openingValue, 0).toFixed(2),
    );
    const stuckValue = Number(slow.reduce((t, r) => t + r.value, 0).toFixed(2));

    return {
      asOn: when,
      beyondDays,
      rows,
      totals,
      slowMoving: slow,
      totalValue,
      stuckValue,
      /**
       * How much of the stuck figure is stock whose age is not knowable
       * because it came from an opening balance. Stated so the headline is
       * not read as a measurement when part of it is a floor.
       */
      openingValue,
      /** What share of the stock value has sat beyond the threshold. */
      stuckPct:
        totalValue > 0
          ? Number(((stuckValue / totalValue) * 100).toFixed(1))
          : null,
      note:
        'Aged on the receipt date of the stock still unsold, under FIFO -- ' +
        'not on the date a product last moved. A product bought every week ' +
        'for three years is not three years old; what is left of it is ' +
        'recent, and that is what this reports.' +
        (openingValue > 0
          ? ' Stock carried over from before the stock ledger existed has no ' +
            'knowable arrival date, so it is banded separately rather than ' +
            'given an age it cannot have.'
          : ''),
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
