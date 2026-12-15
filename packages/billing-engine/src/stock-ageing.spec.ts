import { ageStock, slowMoving, toMovement, valueStock } from './index';
import type { StockMovementDraft } from './index';

/**
 * Stock ageing (roadmap Phase 3).
 *
 * The question these tests are really protecting: *the age of stock is the age
 * of the layers that are left*. Almost every wrong implementation of this
 * report ages the product by its last movement date, which is a different
 * question read as if it were this one -- so the first test here is the one
 * that distinguishes them.
 */

const day = 24 * 60 * 60 * 1000;
const ASON = new Date('2026-12-15T00:00:00Z');
const ago = (days: number) => new Date(ASON.getTime() - days * day);

interface MvArgs {
  date: Date;
  quantity: number;
  rate?: number;
  type?: string;
}

// `direction` is what decides the sign -- `toMovement` takes the absolute
// value of `quantity` -- so a helper that passed only a negative number would
// silently record every issue as a receipt.
const mv = (a: MvArgs) =>
  toMovement({
    tenantId: 't1',
    productId: 'p1',
    date: a.date,
    direction: a.quantity < 0 ? 'OUT' : 'IN',
    quantity: Math.abs(a.quantity),
    rate: a.rate ?? 100,
    type: (a.type ?? (a.quantity >= 0 ? 'PURCHASE' : 'SALE')) as any,
    sourceType: 'PURCHASE_INVOICE',
    sourceId: 's1',
  } as unknown as StockMovementDraft);

const age = (movements: ReturnType<typeof mv>[], asOn = ASON, bands?: number[]) =>
  ageStock(valueStock(movements, 'FIFO').layers, asOn, bands);

describe('ageStock', () => {
  it('ages what is left, not the product', () => {
    // Bought weekly for a year, sold almost all of it. A last-movement report
    // and a first-purchase report would both be wrong here, in opposite
    // directions: 2 days old, or 400 days old. The truth is neither.
    const movements = [
      mv({ date: ago(400), quantity: 100 }),
      mv({ date: ago(200), quantity: 100 }),
      mv({ date: ago(2), quantity: 10 }),
      mv({ date: ago(1), quantity: -195 }),
    ];

    const result = age(movements);

    expect(Number(result.quantity)).toBe(15);
    // 195 issued consumed the 400-day and 200-day layers entirely (200 units),
    // leaving 5 of the 200-day layer and the 10 bought two days ago.
    expect(result.oldestDays).toBe(200);
    const fresh = result.buckets.find((b) => b.fromDays === 0)!;
    const old = result.buckets.find((b) => b.toDays === null)!;
    expect(Number(fresh.quantity)).toBe(10);
    expect(Number(old.quantity)).toBe(5);
  });

  it('ties to the valuation it was derived from', () => {
    const movements = [
      mv({ date: ago(120), quantity: 40, rate: 50 }),
      mv({ date: ago(10), quantity: 60, rate: 80 }),
      mv({ date: ago(5), quantity: -30 }),
    ];

    const valued = valueStock(movements, 'FIFO');
    const result = ageStock(valued.layers, ASON);

    expect(Number(result.quantity)).toBe(Number(valued.quantity));
    expect(Number(result.value)).toBe(Number(valued.value));
    expect(
      result.buckets.reduce((t, b) => t + Number(b.quantity), 0),
    ).toBeCloseTo(Number(valued.quantity), 4);
    expect(
      result.buckets.reduce((t, b) => t + Number(b.value), 0),
    ).toBeCloseTo(Number(valued.value), 2);
  });

  it('values each band at what that stock cost, not at an average', () => {
    const result = age([
      mv({ date: ago(200), quantity: 10, rate: 50 }),
      mv({ date: ago(5), quantity: 10, rate: 500 }),
    ]);

    const fresh = result.buckets.find((b) => b.fromDays === 0)!;
    const old = result.buckets.find((b) => b.toDays === null)!;
    expect(Number(fresh.value)).toBe(5000);
    expect(Number(old.value)).toBe(500);
  });

  it('puts a layer on its band boundary in the lower band', () => {
    // 30 days old belongs in 0-30, not 31-60. Off-by-one here is the
    // difference between a report that reconciles and one that nearly does.
    const result = age([mv({ date: ago(30), quantity: 5 })]);
    const first = result.buckets[0];
    expect(first.toDays).toBe(30);
    expect(Number(first.quantity)).toBe(5);
  });

  it('keeps a negative layer on the report so the totals still tie', () => {
    // Issued more than was ever received -- goods sold before the bill was
    // entered. Dropping it would make this report disagree with the stock
    // report about the same product.
    const movements = [mv({ date: ago(3), quantity: -8 })];
    const result = age(movements);

    expect(Number(result.quantity)).toBe(-8);
    expect(
      result.buckets.reduce((t, b) => t + Number(b.quantity), 0),
    ).toBe(-8);
    const fresh = result.buckets.find((b) => b.fromDays === 0)!;
    expect(Number(fresh.quantity)).toBe(-8);
  });

  it('does not let a negative layer subtract age from the average', () => {
    const result = age([
      mv({ date: ago(100), quantity: 10 }),
      mv({ date: ago(100), quantity: -20 }),
    ]);
    // Both sit at 100 days; the average is 100, not something pulled to zero
    // or negative by the sign of the second.
    expect(result.averageDays).toBe(100);
  });

  it('weights the average by quantity', () => {
    const result = age([
      mv({ date: ago(10), quantity: 90 }),
      mv({ date: ago(110), quantity: 10 }),
    ]);
    // (90*10 + 10*110) / 100 = 20, not the 60 a plain mean of the two dates
    // would give. A plain mean is what makes these reports useless on a
    // product with one forgotten unit.
    expect(result.averageDays).toBe(20);
  });

  it('reports nothing aged when nothing is on hand', () => {
    const result = age([
      mv({ date: ago(50), quantity: 10 }),
      mv({ date: ago(5), quantity: -10 }),
    ]);
    expect(Number(result.quantity)).toBe(0);
    expect(result.oldestDays).toBeNull();
    expect(result.averageDays).toBeNull();
  });

  it('treats stock received after the as-on date as brand new, not negative', () => {
    // Asking "how old is my stock as at 31 March" with an April purchase in
    // the ledger must not produce a -20 day age in the freshest band.
    const result = ageStock(
      valueStock([mv({ date: new Date('2026-12-25T00:00:00Z'), quantity: 5 })], 'FIFO')
        .layers,
      ASON,
    );
    expect(result.oldestDays).toBe(0);
    expect(Number(result.buckets[0].quantity)).toBe(5);
  });

  it('honours custom bands', () => {
    const result = age([mv({ date: ago(10), quantity: 1 })], ASON, [7, 14]);
    expect(result.buckets.map((b) => b.label)).toEqual([
      '0–7 days',
      '8–14 days',
      'Over 14 days',
      // Always present, whatever the bands, so the report's totals tie to the
      // valuation even on a tenant whose stock is entirely pre-ledger.
      'Opening stock (age unknown)',
    ]);
    expect(Number(result.buckets[1].quantity)).toBe(1);
  });
});

describe('slowMoving', () => {
  const stale = (days: number, qty: number, rate: number) =>
    age([mv({ date: ago(days), quantity: qty, rate })]);

  it('ranks on the value stuck, not on the quantity or the age', () => {
    const ranked = slowMoving(
      [
        { productId: 'screws', ageing: stale(365, 400, 2) },
        { productId: 'lathe', ageing: stale(200, 1, 400000) },
        { productId: 'wire', ageing: stale(120, 50, 300) },
      ],
      90,
    );

    expect(ranked.map((r) => r.productId)).toEqual(['lathe', 'wire', 'screws']);
    expect(Number(ranked[0].value)).toBe(400000);
  });

  it('leaves out products whose stock is all inside the threshold', () => {
    const ranked = slowMoving(
      [
        { productId: 'fresh', ageing: stale(5, 100, 100) },
        { productId: 'old', ageing: stale(300, 1, 100) },
      ],
      90,
    );
    expect(ranked.map((r) => r.productId)).toEqual(['old']);
  });

  it('counts only the part of a product that is actually stale', () => {
    const mixed = age([
      mv({ date: ago(5), quantity: 100, rate: 10 }),
      mv({ date: ago(300), quantity: 3, rate: 10 }),
    ]);
    const ranked = slowMoving([{ productId: 'p', ageing: mixed }], 90);
    expect(Number(ranked[0].quantity)).toBe(3);
    expect(Number(ranked[0].value)).toBe(30);
  });
});

describe('ageStock and opening balances', () => {
  const opening = (date: Date, qty: number, rate = 100) =>
    toMovement({
      tenantId: 't1',
      productId: 'p1',
      date,
      direction: 'IN',
      quantity: qty,
      rate,
      type: 'OPENING',
      sourceType: 'OPENING_BALANCE',
      sourceId: 'p1',
    } as unknown as StockMovementDraft);

  it('does not report a placeholder date as an age', () => {
    // What dev actually held: an opening balance seeded at 2000-01-01, which
    // the first version of this report called 9,845 days old.
    const result = age([
      opening(new Date('2000-01-01T00:00:00Z'), 419, 210),
      mv({ date: ago(5), quantity: 200, rate: 203.25 }),
    ]);

    expect(result.oldestDays).toBe(5);
    expect(result.averageDays).toBe(5);
    expect(Number(result.opening.quantity)).toBe(419);
    expect(Number(result.opening.value)).toBe(87990);

    const band = result.buckets.find(
      (b) => b.label === 'Opening stock (age unknown)',
    )!;
    expect(Number(band.quantity)).toBe(419);
    expect(result.buckets.find((b) => b.toDays === null && b.label !== band.label)!
      .quantity.isZero()).toBe(true);
  });

  it('still ties to the valuation with opening stock present', () => {
    const movements = [
      opening(new Date('2000-01-01T00:00:00Z'), 419, 210),
      mv({ date: ago(5), quantity: 200, rate: 203.25 }),
      mv({ date: ago(1), quantity: -19 }),
    ];
    const valued = valueStock(movements, 'FIFO');
    const result = ageStock(valued.layers, ASON);

    expect(Number(result.quantity)).toBe(Number(valued.quantity));
    expect(Number(result.value)).toBe(Number(valued.value));
    expect(
      result.buckets.reduce((t, b) => t + Number(b.quantity), 0),
    ).toBeCloseTo(Number(valued.quantity), 4);
  });

  it('counts opening stock as stuck, because it predates the ledger', () => {
    // Its exact age is unknown, but it is at least as old as the ledger and
    // it is still on the shelf. Leaving it out would tell a business that
    // has never traded its pre-ledger stock that nothing is stuck.
    const result = age([opening(new Date('2000-01-01T00:00:00Z'), 10, 500)]);
    const ranked = slowMoving([{ productId: 'p1', ageing: result }], 90);
    expect(ranked).toHaveLength(1);
    expect(Number(ranked[0].value)).toBe(5000);
    // And it does not claim to know how old it is.
    expect(ranked[0].oldestDays).toBeNull();
  });

  it('ages a real receipt even when opening stock is also on hand', () => {
    const result = age([
      opening(new Date('2000-01-01T00:00:00Z'), 5),
      mv({ date: ago(200), quantity: 7 }),
    ]);
    expect(result.oldestDays).toBe(200);
    const over = result.buckets.find((b) => b.label === 'Over 180 days')!;
    expect(Number(over.quantity)).toBe(7);
  });
});
