import { computeDocumentTotals, roundMoney } from './document-number.util';

/**
 * Guards the money path. Before this suite existed there were no tests on
 * totals, tax or rounding anywhere in the API -- see docs/ACCOUNTING_ROADMAP.md
 * section 2.5. The central invariant asserted throughout is:
 *
 *   totalAmount === subTotal + taxAmount + roundOff
 *
 * which is what makes the figures postable as a balanced double-entry voucher.
 */

const noProduct = () => null;
const compute = (items: any[], directDiscount = 0) =>
  computeDocumentTotals(items, noProduct, directDiscount);

/** The invariant the posting layer depends on. */
const expectBalanced = (t: ReturnType<typeof computeDocumentTotals>) => {
  expect(t.totalAmount).toBeCloseTo(t.subTotal + t.taxAmount + t.roundOff, 6);
};

describe('roundMoney', () => {
  it('rounds to paise', () => {
    expect(roundMoney(118.004)).toBe(118);
    expect(roundMoney(118.005)).toBe(118.01);
    expect(roundMoney(118.006)).toBe(118.01);
  });

  it('kills binary floating-point dust', () => {
    expect(roundMoney(0.1 + 0.2)).toBe(0.3);
    expect(roundMoney(100 * 1.18)).toBe(118);
  });

  it('keeps the sign when rounding negatives', () => {
    expect(roundMoney(-0.494)).toBe(-0.49);
  });
});

describe('computeDocumentTotals', () => {
  it('computes a simple taxed line', () => {
    const t = compute([{ name: 'A', qty: 1, price: 100, taxRate: 18 }]);

    expect(t.subTotal).toBe(100);
    expect(t.taxAmount).toBe(18);
    expect(t.totalAmount).toBe(118);
    expect(t.roundOff).toBe(0);
    expectBalanced(t);
  });

  it('applies a line discount to the rate before tax', () => {
    const t = compute([
      { name: 'A', qty: 2, price: 100, taxRate: 18, discountRate: 10 },
    ]);

    // 100 - 10% = 90, x2 = 180 taxable, 18% = 32.40
    expect(t.subTotal).toBe(180);
    expect(t.taxAmount).toBe(32.4);
    expect(t.discountAmount).toBe(20);
    expect(t.totalAmount).toBe(212);
    expectBalanced(t);
  });

  it('rounds the grand total to the nearest rupee and records the difference', () => {
    // 99.99 + 18% = 117.9882 -> exact 117.99, rounded to 118, roundOff +0.01
    const t = compute([{ name: 'A', qty: 1, price: 99.99, taxRate: 18 }]);

    expect(t.subTotal).toBe(99.99);
    expect(t.taxAmount).toBe(18);
    expect(t.totalAmount).toBe(118);
    expect(t.roundOff).toBe(0.01);
    expectBalanced(t);
  });

  it('records a negative roundOff when the total rounds down', () => {
    // 100.40 exact -> 100, so roundOff is -0.40
    const t = compute([{ name: 'A', qty: 1, price: 100.4, taxRate: 0 }]);

    expect(t.totalAmount).toBe(100);
    expect(t.roundOff).toBe(-0.4);
    expectBalanced(t);
  });

  it('rounds .50 up, per invoicing convention', () => {
    const t = compute([{ name: 'A', qty: 1, price: 100.5, taxRate: 0 }]);

    expect(t.totalAmount).toBe(101);
    expect(t.roundOff).toBe(0.5);
    expectBalanced(t);
  });

  it('sums rounded lines, so stored line totals reconcile to the document', () => {
    const t = compute([
      { name: 'A', qty: 3, price: 33.33, taxRate: 5 },
      { name: 'B', qty: 7, price: 12.57, taxRate: 12 },
      { name: 'C', qty: 1, price: 999.99, taxRate: 18 },
    ]);

    const lineSum = t.items.reduce((s, i) => s + i.total, 0);
    expect(roundMoney(lineSum)).toBe(roundMoney(t.subTotal + t.taxAmount));
    expectBalanced(t);
  });

  it('carries a document-level discount into the discount total', () => {
    const t = compute([{ name: 'A', qty: 1, price: 100, taxRate: 0 }], 25);

    expect(t.discountAmount).toBe(25);
    expectBalanced(t);
  });

  it('handles a zero-tax (exempt) document', () => {
    const t = compute([{ name: 'A', qty: 4, price: 50, taxRate: 0 }]);

    expect(t.taxAmount).toBe(0);
    expect(t.totalAmount).toBe(200);
    expect(t.roundOff).toBe(0);
    expectBalanced(t);
  });

  it('returns zeroes for an empty document', () => {
    const t = compute([]);

    expect(t.items).toHaveLength(0);
    expect(t.subTotal).toBe(0);
    expect(t.taxAmount).toBe(0);
    expect(t.totalAmount).toBe(0);
    expect(t.roundOff).toBe(0);
    expectBalanced(t);
  });

  it('falls back to the product rate, tax and HSN when the line omits them', () => {
    const product = {
      id: 'p1',
      name: 'From product',
      salesPrice: 200,
      purchasePrice: 150,
      taxRate: 12,
      hsnCode: '1234',
    };
    const t = computeDocumentTotals([{ productId: 'p1' }], () => product);

    expect(t.items[0].name).toBe('From product');
    expect(t.items[0].price).toBe(200);
    expect(t.items[0].taxRate).toBe(12);
    expect(t.items[0].hsnCode).toBe('1234');
    expect(t.totalAmount).toBe(224);
    expectBalanced(t);
  });

  it('uses the purchase price when asked for it', () => {
    const product = {
      id: 'p1',
      name: 'P',
      salesPrice: 200,
      purchasePrice: 150,
      taxRate: 0,
    };
    const t = computeDocumentTotals([{ productId: 'p1' }], () => product, 0, 'purchasePrice');

    expect(t.items[0].price).toBe(150);
    expect(t.totalAmount).toBe(150);
    expectBalanced(t);
  });

  it('stays balanced across a spread of awkward rates and quantities', () => {
    const rates = [0, 0.25, 3, 5, 12, 18, 28];
    for (const taxRate of rates) {
      for (const qty of [1, 3, 7, 13]) {
        for (const price of [0.01, 1.99, 33.33, 99.99, 1234.56]) {
          expectBalanced(compute([{ name: 'x', qty, price, taxRate }]));
        }
      }
    }
  });
});
