import { hsnSummary, isStatutoryRate, rateSlabRegister, type RegisterLine } from './registers';

function line(over: Partial<RegisterLine> = {}): RegisterLine {
  return {
    taxRate: 18,
    taxableValue: 100,
    cgstAmount: 9,
    sgstAmount: 9,
    igstAmount: 0,
    cessAmount: 0,
    documentId: 'doc-1',
    hsnCode: '6109',
    uqc: 'PCS',
    quantity: 1,
    basis: 'STATES_MATCH',
    ...over,
  };
}

describe('isStatutoryRate', () => {
  it('accepts the slabs GST allows', () => {
    for (const rate of [0, 5, 12, 18, 28]) {
      expect(isStatutoryRate(rate)).toBe(true);
    }
  });

  it('accepts 0.25 and 3, which look like typos and are not', () => {
    // Bullion and precious stones. Rejecting them as "obviously wrong" is a
    // mistake waiting to be made.
    expect(isStatutoryRate(0.25)).toBe(true);
    expect(isStatutoryRate(3)).toBe(true);
  });

  it('refuses the rates found in live data that no slab allows', () => {
    expect(isStatutoryRate(10)).toBe(false);
    expect(isStatutoryRate(2)).toBe(false);
  });
});

describe('rateSlabRegister', () => {
  it('groups lines by slab and totals the heads', () => {
    const register = rateSlabRegister([
      line({ taxRate: 18, taxableValue: 100, cgstAmount: 9, sgstAmount: 9 }),
      line({ taxRate: 18, taxableValue: 50, cgstAmount: 4.5, sgstAmount: 4.5 }),
      line({ taxRate: 5, taxableValue: 200, cgstAmount: 5, sgstAmount: 5 }),
    ]);

    expect(register.rows).toHaveLength(2);
    const eighteen = register.rows.find((r) => r.taxRate === 18)!;
    expect(eighteen.taxableValue.toFixed(2)).toBe('150.00');
    expect(eighteen.totalTax.toFixed(2)).toBe('27.00');
    expect(register.taxableValue.toFixed(2)).toBe('350.00');
    expect(register.totalTax.toFixed(2)).toBe('37.00');
  });

  it('sorts slabs ascending, as a register reads', () => {
    const register = rateSlabRegister([
      line({ taxRate: 28 }),
      line({ taxRate: 5 }),
      line({ taxRate: 12 }),
    ]);
    expect(register.rows.map((r) => r.taxRate)).toEqual([5, 12, 28]);
  });

  it('counts a document once per slab, not once per line', () => {
    // An invoice with two 18% lines is one document in that row.
    const register = rateSlabRegister([
      line({ documentId: 'inv-1' }),
      line({ documentId: 'inv-1' }),
      line({ documentId: 'inv-2' }),
    ]);
    expect(register.rows[0].documentCount).toBe(2);
    expect(register.rows[0].lineCount).toBe(3);
  });

  it('counts a document once in the total even across slabs', () => {
    // One invoice with a 5% line and an 18% line is one document, not two.
    const register = rateSlabRegister([
      line({ documentId: 'inv-1', taxRate: 5 }),
      line({ documentId: 'inv-1', taxRate: 18 }),
    ]);
    expect(register.documentCount).toBe(1);
    expect(register.rows).toHaveLength(2);
  });

  it('flags a non-statutory slab instead of dropping it', () => {
    // Two live invoice lines carry 10% and 2%. A register that hides them is
    // how they reach a return.
    const register = rateSlabRegister([
      line({ taxRate: 10 }),
      line({ taxRate: 18 }),
    ]);
    expect(register.nonStatutoryRates).toEqual([10]);
    expect(register.rows.find((r) => r.taxRate === 10)!.isNonStatutory).toBe(true);
    expect(register.rows.find((r) => r.taxRate === 18)!.isNonStatutory).toBe(false);
  });

  it('keeps a non-statutory slab inside the totals', () => {
    // It is real money that was really collected. Excluding it would make the
    // register disagree with the books.
    const register = rateSlabRegister([
      line({ taxRate: 10, taxableValue: 100, cgstAmount: 5, sgstAmount: 5 }),
    ]);
    expect(register.taxableValue.toFixed(2)).toBe('100.00');
    expect(register.totalTax.toFixed(2)).toBe('10.00');
  });

  it('names the value of lines whose place of supply is unknown', () => {
    // These are the rows a return must refuse. 182 of 252 live documents were
    // in this state, and in a return they are silently dropped.
    const register = rateSlabRegister([
      line({ basis: 'UNKNOWN', taxableValue: 400 }),
      line({ basis: 'STATES_MATCH', taxableValue: 100 }),
    ]);
    expect(register.undeterminedTaxableValue.toFixed(2)).toBe('400.00');
    expect(register.undeterminedLineCount).toBe(1);
    // Still counted in the total: the sale happened.
    expect(register.taxableValue.toFixed(2)).toBe('500.00');
  });

  it('is empty, not broken, with no lines', () => {
    const register = rateSlabRegister([]);
    expect(register.rows).toEqual([]);
    expect(register.taxableValue.toFixed(2)).toBe('0.00');
    expect(register.documentCount).toBe(0);
  });

  it('keeps IGST and CGST/SGST separate in the same slab', () => {
    const register = rateSlabRegister([
      line({ cgstAmount: 9, sgstAmount: 9, igstAmount: 0 }),
      line({ cgstAmount: 0, sgstAmount: 0, igstAmount: 18 }),
    ]);
    const row = register.rows[0];
    expect(row.cgstAmount.toFixed(2)).toBe('9.00');
    expect(row.igstAmount.toFixed(2)).toBe('18.00');
    expect(row.totalTax.toFixed(2)).toBe('36.00');
  });
});

describe('hsnSummary', () => {
  it('groups by HSN and UQC together', () => {
    // The same HSN sold in kilograms and in pieces is two rows: the portal
    // reports quantity per unit, and summing them reports a quantity in no
    // unit at all.
    const summary = hsnSummary([
      line({ hsnCode: '6109', uqc: 'PCS', quantity: 3 }),
      line({ hsnCode: '6109', uqc: 'KGS', quantity: 2 }),
      line({ hsnCode: '6109', uqc: 'PCS', quantity: 1 }),
    ]);
    expect(summary.rows).toHaveLength(2);
    const pcs = summary.rows.find((r) => r.uqc === 'PCS')!;
    expect(pcs.quantity.toFixed(2)).toBe('4.00');
  });

  it('keeps a row missing its HSN, and says what is missing', () => {
    // Dropping it makes the summary's taxable value disagree with the
    // rate-slab register, and reconciling two reports that should tie is how
    // an evening disappears.
    const summary = hsnSummary([
      line({ hsnCode: null, taxableValue: 100 }),
      line({ hsnCode: '6109', taxableValue: 50 }),
    ]);
    expect(summary.taxableValue.toFixed(2)).toBe('150.00');
    expect(summary.unfilableRows).toBe(1);
    expect(summary.unfilableTaxableValue.toFixed(2)).toBe('100.00');
    expect(summary.rows[0].missing).toEqual(['HSN']);
  });

  it('flags a missing UQC as well as a missing HSN', () => {
    const summary = hsnSummary([line({ hsnCode: null, uqc: null })]);
    expect(summary.rows[0].missing).toEqual(['HSN', 'UQC']);
    expect(summary.rows[0].isUnfilable).toBe(true);
  });

  it('puts unfilable rows first, because they are the ones needing action', () => {
    const summary = hsnSummary([
      line({ hsnCode: '6109' }),
      line({ hsnCode: null }),
      line({ hsnCode: '4901' }),
    ]);
    expect(summary.rows[0].isUnfilable).toBe(true);
    expect(summary.rows.slice(1).every((r) => !r.isUnfilable)).toBe(true);
  });

  it('treats blank strings as missing, not as a group of their own', () => {
    const summary = hsnSummary([
      line({ hsnCode: '   ', uqc: '' }),
      line({ hsnCode: null, uqc: null }),
    ]);
    expect(summary.rows).toHaveLength(1);
    expect(summary.rows[0].lineCount).toBe(2);
  });

  it('ties to the rate-slab register on taxable value, which is the point', () => {
    // Both reports read the same lines. If they ever disagree, one of them is
    // dropping rows, and this test is what catches that.
    const lines = [
      line({ taxRate: 5, taxableValue: 200, hsnCode: '4901' }),
      line({ taxRate: 18, taxableValue: 100, hsnCode: null }),
      line({ taxRate: 18, taxableValue: 50, hsnCode: '6109', uqc: null }),
    ];
    expect(hsnSummary(lines).taxableValue.toFixed(2)).toBe(
      rateSlabRegister(lines).taxableValue.toFixed(2),
    );
    expect(hsnSummary(lines).totalTax.toFixed(2)).toBe(
      rateSlabRegister(lines).totalTax.toFixed(2),
    );
  });
});
