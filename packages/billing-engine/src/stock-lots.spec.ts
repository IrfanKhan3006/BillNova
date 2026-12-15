import {
  allocateIssue,
  batchesOnHand,
  expiryBuckets,
  NO_TRACKING,
  reorderStatus,
  trackingProblems,
  valueStock,
} from './stock';
import type { StockMovement } from './stock';
import { toAmount, toQuantity } from './money';

const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

interface MvArgs {
  quantity: number;
  rate?: number;
  date?: Date;
  warehouseId?: string | null;
  batchNumber?: string | null;
  serialNumber?: string | null;
  expiryDate?: Date | null;
}

function mv(p: MvArgs): StockMovement {
  return {
    productId: 'p1',
    quantity: toQuantity(p.quantity),
    rate: toAmount(p.rate ?? 0),
    type: p.quantity > 0 ? 'PURCHASE' : 'SALE',
    sourceType: p.quantity > 0 ? 'PURCHASE_INVOICE' : 'INVOICE',
    sourceId: 's1',
    date: p.date ?? d('2026-01-01'),
    warehouseId: p.warehouseId ?? null,
    batchNumber: p.batchNumber ?? null,
    serialNumber: p.serialNumber ?? null,
    expiryDate: p.expiryDate ?? null,
  };
}

describe('tracking policy', () => {
  it('asks nothing of an untracked product', () => {
    expect(trackingProblems(NO_TRACKING, { quantity: 5 })).toEqual([]);
  });

  it('refuses a batch-tracked line with no batch', () => {
    const p = trackingProblems(
      { mode: 'BATCH', tracksExpiry: false },
      { quantity: 5 },
    );
    expect(p).toHaveLength(1);
    expect(p[0]).toMatch(/batch number/);
  });

  it('treats whitespace as no batch at all', () => {
    const p = trackingProblems(
      { mode: 'BATCH', tracksExpiry: false },
      { quantity: 5, batchNumber: '   ' },
    );
    expect(p).toHaveLength(1);
  });

  it('insists a serial line is one unit', () => {
    const p = trackingProblems(
      { mode: 'SERIAL', tracksExpiry: false },
      { quantity: 3, serialNumber: 'SN-1' },
    );
    expect(p).toHaveLength(1);
    expect(p[0]).toMatch(/single unit/);
  });

  it('accepts a serial line of exactly one, in either direction', () => {
    const policy = { mode: 'SERIAL' as const, tracksExpiry: false };
    expect(trackingProblems(policy, { quantity: 1, serialNumber: 'SN-1' })).toEqual([]);
    expect(trackingProblems(policy, { quantity: -1, serialNumber: 'SN-1' })).toEqual([]);
  });

  it('asks for expiry separately from batch', () => {
    const p = trackingProblems(
      { mode: 'BATCH', tracksExpiry: true },
      { quantity: 5, batchNumber: 'B1' },
    );
    expect(p).toHaveLength(1);
    expect(p[0]).toMatch(/expiry/);
  });

  it('allows a batch number on an untracked product', () => {
    // Extra information, not an error: the user may know something the
    // product record does not.
    expect(
      trackingProblems(NO_TRACKING, { quantity: 5, batchNumber: 'B1' }),
    ).toEqual([]);
  });
});

describe('batches on hand', () => {
  const movements = [
    mv({ quantity: 100, rate: 10, batchNumber: 'B1', expiryDate: d('2027-06-30') }),
    mv({ quantity: 50, rate: 12, batchNumber: 'B2', expiryDate: d('2027-01-31') }),
    mv({ quantity: -30, rate: 25, batchNumber: 'B1' }),
  ];

  it('nets each lot and keeps cost off the selling price', () => {
    const lots = batchesOnHand(movements);
    const b1 = lots.find((l) => l.batchNumber === 'B1')!;
    expect(b1.quantity.toString()).toBe('70');
    // 10, the purchase cost -- not blended with the 25 it sold at.
    expect(Number(b1.rate)).toBe(10);
  });

  it('drops lots that have gone to zero', () => {
    const lots = batchesOnHand([
      mv({ quantity: 10, rate: 5, batchNumber: 'GONE' }),
      mv({ quantity: -10, rate: 9, batchNumber: 'GONE' }),
    ]);
    expect(lots).toHaveLength(0);
  });

  it('keeps a negative lot, because it is an error worth seeing', () => {
    const lots = batchesOnHand([mv({ quantity: -4, rate: 9, batchNumber: 'ODD' })]);
    expect(lots).toHaveLength(1);
    expect(lots[0].quantity.toString()).toBe('-4');
  });

  it('splits one lot across two warehouses', () => {
    const lots = batchesOnHand([
      mv({ quantity: 10, rate: 5, batchNumber: 'B1', warehouseId: 'w1' }),
      mv({ quantity: 7, rate: 5, batchNumber: 'B1', warehouseId: 'w2' }),
    ]);
    expect(lots).toHaveLength(2);
    expect(lots.map((l) => l.quantity.toString()).sort()).toEqual(['10', '7']);
  });

  it('sorts first-expiry-first, undated last', () => {
    const lots = batchesOnHand([
      mv({ quantity: 5, rate: 1, batchNumber: 'NONE' }),
      mv({ quantity: 5, rate: 1, batchNumber: 'LATE', expiryDate: d('2029-01-01') }),
      mv({ quantity: 5, rate: 1, batchNumber: 'SOON', expiryDate: d('2027-01-01') }),
    ]);
    expect(lots.map((l) => l.batchNumber)).toEqual(['SOON', 'LATE', 'NONE']);
  });

  it('fills a missing expiry from a later movement but never overwrites one', () => {
    const lots = batchesOnHand([
      mv({ quantity: 5, rate: 1, batchNumber: 'B1', expiryDate: d('2027-01-01') }),
      mv({ quantity: 5, rate: 1, batchNumber: 'B1', expiryDate: d('2028-01-01') }),
    ]);
    expect(lots[0].expiryDate).toEqual(d('2027-01-01'));
  });
});

describe('allocating an issue', () => {
  const lots = batchesOnHand([
    mv({ quantity: 100, rate: 10, batchNumber: 'OLD', expiryDate: d('2027-12-31') }),
    mv({ quantity: 40, rate: 11, batchNumber: 'SOON', expiryDate: d('2027-02-28') }),
  ]);

  it('takes the soonest-expiring lot first, not the oldest receipt', () => {
    const r = allocateIssue(lots, 50);
    expect(r.allocations[0].batchNumber).toBe('SOON');
    expect(r.allocations[0].quantity.toString()).toBe('40');
    expect(r.allocations[1].batchNumber).toBe('OLD');
    expect(r.allocations[1].quantity.toString()).toBe('10');
    expect(r.shortfall.toString()).toBe('0');
  });

  it('carries each lot own cost into the allocation', () => {
    const r = allocateIssue(lots, 50);
    expect(Number(r.allocations[0].rate)).toBe(11);
    expect(Number(r.allocations[1].rate)).toBe(10);
  });

  it('reports a shortfall instead of throwing', () => {
    const r = allocateIssue(lots, 500);
    expect(r.shortfall.toString()).toBe('360');
    expect(r.allocations).toHaveLength(2);
  });

  it('refuses to quietly issue expired stock', () => {
    const r = allocateIssue(lots, 50, { asOn: d('2027-06-01') });
    // SOON expired on 28 Feb, so only OLD is usable and the rest is short.
    expect(r.allocations).toHaveLength(1);
    expect(r.allocations[0].batchNumber).toBe('OLD');
    expect(r.shortfall.toString()).toBe('0');

    const big = allocateIssue(lots, 140, { asOn: d('2027-06-01') });
    expect(big.shortfall.toString()).toBe('40');
  });

  it('confines an issue to one warehouse when asked', () => {
    const split = batchesOnHand([
      mv({ quantity: 10, rate: 5, batchNumber: 'B1', warehouseId: 'w1' }),
      mv({ quantity: 10, rate: 5, batchNumber: 'B1', warehouseId: 'w2' }),
    ]);
    const r = allocateIssue(split, 15, { warehouseId: 'w1' });
    expect(r.allocations).toHaveLength(1);
    expect(r.shortfall.toString()).toBe('5');
  });

  it('allocates nothing for a zero issue', () => {
    const r = allocateIssue(lots, 0);
    expect(r.allocations).toHaveLength(0);
    expect(r.shortfall.toString()).toBe('0');
  });

  it('never allocates more than was asked for', () => {
    const r = allocateIssue(lots, 7);
    const total = r.allocations.reduce((t, a) => t + Number(a.quantity), 0);
    expect(total).toBe(7);
  });
});

describe('expiry buckets', () => {
  const asOn = d('2026-12-15');
  const lots = batchesOnHand([
    mv({ quantity: 10, rate: 2, batchNumber: 'DEAD', expiryDate: d('2026-11-01') }),
    mv({ quantity: 20, rate: 2, batchNumber: 'SOON', expiryDate: d('2027-01-01') }),
    mv({ quantity: 30, rate: 2, batchNumber: 'LATER', expiryDate: d('2027-03-01') }),
    mv({ quantity: 40, rate: 2, batchNumber: 'FAR', expiryDate: d('2028-01-01') }),
    mv({ quantity: 50, rate: 2, batchNumber: 'NEVER' }),
  ]);

  it('puts expired stock in its own bucket, first', () => {
    const b = expiryBuckets(lots, asOn);
    expect(b[0].label).toBe('Expired');
    expect(b[0].quantity.toString()).toBe('10');
  });

  it('buckets by days remaining', () => {
    const b = expiryBuckets(lots, asOn);
    const byLabel = Object.fromEntries(b.map((x) => [x.label, x.quantity.toString()]));
    expect(byLabel['Within 30 days']).toBe('20');
    expect(byLabel['Within 90 days']).toBe('30');
    expect(byLabel['Beyond 90 days']).toBe('40');
    expect(byLabel['No expiry']).toBe('50');
  });

  it('totals to the same quantity as the stock report', () => {
    // The property that matters: no lot is silently dropped.
    const b = expiryBuckets(lots, asOn);
    const bucketed = b.reduce((t, x) => t + Number(x.quantity), 0);
    const onHand = lots.reduce((t, l) => t + Number(l.quantity), 0);
    expect(bucketed).toBe(onHand);
    expect(bucketed).toBe(150);
  });

  it('values each bucket', () => {
    const b = expiryBuckets(lots, asOn);
    expect(Number(b[0].value)).toBe(20);
  });
});

describe('valuation', () => {
  it('FIFO leaves the closing value made of the newest purchases', () => {
    const v = valueStock([
      mv({ quantity: 10, rate: 100, date: d('2026-01-01') }),
      mv({ quantity: 10, rate: 150, date: d('2026-06-01') }),
      mv({ quantity: -10, rate: 400, date: d('2026-07-01') }),
    ]);
    expect(v.quantity.toString()).toBe('10');
    // The 100s were consumed; the 150s remain.
    expect(Number(v.value)).toBe(1500);
    expect(Number(v.rate)).toBe(150);
  });

  it('never values stock at what it sold for', () => {
    const v = valueStock([
      mv({ quantity: 10, rate: 100, date: d('2026-01-01') }),
      mv({ quantity: -5, rate: 999, date: d('2026-02-01') }),
    ]);
    expect(Number(v.value)).toBe(500);
  });

  it('consumes partial layers correctly', () => {
    const v = valueStock([
      mv({ quantity: 10, rate: 100, date: d('2026-01-01') }),
      mv({ quantity: 10, rate: 200, date: d('2026-02-01') }),
      mv({ quantity: -15, rate: 999, date: d('2026-03-01') }),
    ]);
    expect(v.quantity.toString()).toBe('5');
    expect(Number(v.value)).toBe(1000);
  });

  it('orders by date, not by the order given', () => {
    const v = valueStock([
      mv({ quantity: -10, rate: 999, date: d('2026-07-01') }),
      mv({ quantity: 10, rate: 150, date: d('2026-06-01') }),
      mv({ quantity: 10, rate: 100, date: d('2026-01-01') }),
    ]);
    expect(Number(v.value)).toBe(1500);
  });

  it('goes negative honestly rather than refusing', () => {
    const v = valueStock([
      mv({ quantity: 5, rate: 100, date: d('2026-01-01') }),
      mv({ quantity: -8, rate: 999, date: d('2026-02-01') }),
    ]);
    expect(v.quantity.toString()).toBe('-3');
    expect(Number(v.value)).toBeLessThan(0);
  });

  it('weighted average blends the inward rates only', () => {
    const v = valueStock(
      [
        mv({ quantity: 10, rate: 100, date: d('2026-01-01') }),
        mv({ quantity: 10, rate: 200, date: d('2026-02-01') }),
        mv({ quantity: -5, rate: 999, date: d('2026-03-01') }),
      ],
      'WEIGHTED_AVERAGE',
    );
    expect(Number(v.rate)).toBe(150);
    expect(v.quantity.toString()).toBe('15');
    expect(Number(v.value)).toBe(2250);
  });

  it('values an empty ledger at zero without dividing by zero', () => {
    const v = valueStock([]);
    expect(Number(v.value)).toBe(0);
    expect(Number(v.rate)).toBe(0);
  });
});

describe('reorder', () => {
  it('stays quiet when no level is set', () => {
    expect(reorderStatus({ onHand: 0, reorderLevel: null }).needsReorder).toBe(false);
  });

  it('fires below the level', () => {
    const r = reorderStatus({ onHand: 5, reorderLevel: 20 });
    expect(r.needsReorder).toBe(true);
    expect(r.shortBy.toString()).toBe('15');
  });

  it('counts what is already on order, so the alert is not repeated', () => {
    const r = reorderStatus({ onHand: 5, reorderLevel: 20, onOrder: 50 });
    expect(r.needsReorder).toBe(false);
  });

  it('suggests the reorder batch size when there is one', () => {
    const r = reorderStatus({ onHand: 5, reorderLevel: 20, reorderQuantity: 100 });
    expect(r.suggestedOrder.toString()).toBe('100');
  });

  it('suggests the shortfall when there is no batch size', () => {
    const r = reorderStatus({ onHand: 5, reorderLevel: 20 });
    expect(r.suggestedOrder.toString()).toBe('15');
  });

  it('does not fire exactly at the level', () => {
    expect(reorderStatus({ onHand: 20, reorderLevel: 20 }).needsReorder).toBe(false);
  });
});
