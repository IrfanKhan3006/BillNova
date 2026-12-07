import {
  computeDocumentTotals,
  generateDocumentNumber,
  roundMoney,
  roundQuantity,
} from './document-number.util';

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

  describe('fractional quantities', () => {
    // Quantities are DECIMAL(18,4): Product.unit offers KG and LTR, which an
    // integer quantity made unusable. This previously rounded, so 1.5 kg was
    // billed as 2 and 0.25 was rounded up to 1.
    it('bills a fractional quantity without rounding it', () => {
      const t = compute([{ name: 'Rice', qty: 1.5, price: 100, taxRate: 0 }]);

      expect(t.items[0].qty).toBe(1.5);
      expect(t.subTotal).toBe(150);
      expectBalanced(t);
    });

    it('keeps a quantity below one instead of clamping it up', () => {
      const t = compute([{ name: 'Oil', qty: 0.25, price: 400, taxRate: 0 }]);

      expect(t.items[0].qty).toBe(0.25);
      expect(t.subTotal).toBe(100);
      expectBalanced(t);
    });

    it('taxes a fractional line correctly', () => {
      const t = compute([{ name: 'Rice', qty: 2.5, price: 99.99, taxRate: 5 }]);

      // 99.99 x 2.5 = 249.975 -> 249.98 taxable, 5% = 12.50
      expect(t.subTotal).toBe(249.98);
      expect(t.taxAmount).toBe(12.5);
      expectBalanced(t);
    });

    it('rounds a quantity to the 4dp the column stores', () => {
      expect(roundQuantity(0.12345)).toBe(0.1235);
      expect(roundQuantity(1.5)).toBe(1.5);
    });

    it('falls back to 1 for a missing or non-positive quantity', () => {
      expect(compute([{ name: 'A', price: 10, taxRate: 0 }]).items[0].qty).toBe(1);
      expect(
        compute([{ name: 'A', qty: 0, price: 10, taxRate: 0 }]).items[0].qty,
      ).toBe(1);
      expect(
        compute([{ name: 'A', qty: -3, price: 10, taxRate: 0 }]).items[0].qty,
      ).toBe(1);
    });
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

describe('generateDocumentNumber: which scheme runs', () => {
  /**
   * The switchover itself. A tenant with a `number_series` row must get the
   * atomic path; a tenant without one must keep the legacy counter, because
   * that is every live tenant until the seeder has run.
   */

  function fakeTx(opts: { series?: boolean; existing?: string[] } = {}) {
    const existing = new Set(opts.existing ?? []);
    let nextNumber = 7;
    const tenantUpdates: unknown[] = [];

    const tx = {
      async $queryRawUnsafe(_sql: string, ..._params: unknown[]) {
        if (!opts.series) return [];
        const counter = nextNumber;
        nextNumber += 1;
        return [
          {
            prefix: 'QT',
            separator: '-',
            padding: 5,
            resetAnnually: false,
            counter,
          },
        ];
      },
      quotation: {
        async count() {
          return existing.size;
        },
        async findFirst({ where }: { where: Record<string, unknown> }) {
          const number = where.quotationNumber as string;
          return existing.has(number) ? { id: 'x' } : null;
        },
      },
      tenant: {
        async update(args: unknown) {
          tenantUpdates.push(args);
          return {};
        },
      },
    };

    return { tx, tenantUpdates };
  }

  const config = {
    numberField: 'quotationNumber',
    counterField: 'quotationCounter',
    prefix: 'QT',
    currentCounter: 41,
    seriesType: 'QUOTATION' as const,
  };

  it('uses the series when the tenant has one, ignoring the legacy counter', async () => {
    const { tx } = fakeTx({ series: true });

    const result = await generateDocumentNumber(tx as never, 't1', {
      ...config,
      delegate: tx.quotation,
    });

    // 7 from the series, not 42 from the tenant counter.
    expect(result).toEqual({ documentNumber: 'QT-00007', nextCounter: 7 });
  });

  it('keeps the legacy counter in step with the series', async () => {
    // So that a tenant moved back off the series does not start handing out
    // numbers that already exist.
    const { tx, tenantUpdates } = fakeTx({ series: true });

    await generateDocumentNumber(tx as never, 't1', {
      ...config,
      delegate: tx.quotation,
    });

    expect(tenantUpdates).toEqual([
      { where: { id: 't1' }, data: { quotationCounter: 7 } },
    ]);
  });

  it('falls back to the legacy counter when the tenant has no series', async () => {
    const { tx } = fakeTx({ series: false });

    const result = await generateDocumentNumber(tx as never, 't1', {
      ...config,
      delegate: tx.quotation,
    });

    expect(result).toEqual({ documentNumber: 'QT-00042', nextCounter: 42 });
  });

  it('skips the series entirely when no seriesType is given', async () => {
    const { tx } = fakeTx({ series: true });
    const spy = jest.spyOn(tx, '$queryRawUnsafe');

    const result = await generateDocumentNumber(tx as never, 't1', {
      numberField: 'quotationNumber',
      counterField: 'quotationCounter',
      prefix: 'QT',
      currentCounter: 41,
      delegate: tx.quotation,
    });

    expect(spy).not.toHaveBeenCalled();
    expect(result.documentNumber).toBe('QT-00042');
  });

  it('walks past a number the document table already holds, on either scheme', async () => {
    const seeded = fakeTx({ series: true, existing: ['QT-00007'] });
    await expect(
      generateDocumentNumber(seeded.tx as never, 't1', {
        ...config,
        delegate: seeded.tx.quotation,
      }),
    ).resolves.toMatchObject({ documentNumber: 'QT-00008' });

    const legacy = fakeTx({ series: false, existing: ['QT-00042'] });
    await expect(
      generateDocumentNumber(legacy.tx as never, 't1', {
        ...config,
        delegate: legacy.tx.quotation,
      }),
    ).resolves.toMatchObject({ documentNumber: 'QT-00043' });
  });
});
