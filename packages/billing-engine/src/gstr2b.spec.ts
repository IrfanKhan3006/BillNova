import {
  MATCH_TOLERANCE,
  matchKey,
  reconcileGstr2b,
  type BookBill,
  type Gstr2bRow,
} from './gstr2b';

function bill(over: Partial<BookBill> = {}): BookBill {
  return {
    id: 'b1',
    supplierGstin: '27AALCS1234A1ZX',
    supplierName: 'A Supplier',
    invoiceNumber: 'INV-001',
    taxableValue: 1000,
    igstAmount: 0,
    cgstAmount: 90,
    sgstAmount: 90,
    ...over,
  };
}

function portal(over: Partial<Gstr2bRow> = {}): Gstr2bRow {
  return {
    supplierGstin: '27AALCS1234A1ZX',
    supplierName: 'A Supplier',
    invoiceNumber: 'INV-001',
    taxableValue: 1000,
    igstAmount: 0,
    cgstAmount: 90,
    sgstAmount: 90,
    ...over,
  };
}

describe('matchKey', () => {
  it('reads the many ways humans type one invoice number as one key', () => {
    // Typed by a human at both ends. Without this the report is all
    // mismatches and nobody reads it.
    const k = matchKey('27AALCS1234A1ZX', 'INV-001');
    for (const variant of ['inv001', 'INV/001', 'inv 001', 'INV_001', 'Inv.001']) {
      expect(matchKey('27aalcs1234a1zx', variant)).toBe(k);
    }
  });

  it('ignores leading zeroes', () => {
    expect(matchKey('X', '0001')).toBe(matchKey('X', '1'));
  });

  it('does not merge different suppliers with the same number', () => {
    // Every supplier starts at invoice 1. Keying on the number alone would
    // match them all to each other.
    expect(matchKey('A', 'INV-1')).not.toBe(matchKey('B', 'INV-1'));
  });
});

describe('reconcileGstr2b: the four outcomes', () => {
  it('matches a bill the supplier declared identically', () => {
    const r = reconcileGstr2b([bill()], [portal()]);
    expect(r.summary.matched).toBe(1);
    expect(r.rows[0].status).toBe('MATCHED');
  });

  it('tolerates a rupee of rounding on either side', () => {
    // Both sides round independently. Exact equality would report a mismatch
    // on nearly every invoice.
    const r = reconcileGstr2b([bill()], [portal({ cgstAmount: 90.5, sgstAmount: 90 })]);
    expect(r.summary.matched).toBe(1);
    expect(MATCH_TOLERANCE).toBe(1);
  });

  it('reports a mismatch when the tax differs by more than the tolerance', () => {
    const r = reconcileGstr2b([bill()], [portal({ cgstAmount: 45, sgstAmount: 45 })]);
    expect(r.summary.mismatched).toBe(1);
    expect(r.rows[0].status).toBe('MISMATCHED');
    expect(r.rows[0].difference!.totalTax.toFixed(2)).toBe('90.00');
  });

  it('flags a bill the supplier has not declared', () => {
    const r = reconcileGstr2b([bill()], []);
    expect(r.summary.missingIn2b).toBe(1);
    expect(r.rows[0].status).toBe('MISSING_IN_2B');
    expect(r.rows[0].notes[0]).toMatch(/not declared/);
  });

  it('flags a declared supply we never recorded', () => {
    // The alarming reading: somebody issued an invoice against our GSTIN.
    const r = reconcileGstr2b([], [portal()]);
    expect(r.summary.missingInBooks).toBe(1);
    expect(r.rows[0].status).toBe('MISSING_IN_BOOKS');
    expect(r.rows[0].notes[0]).toMatch(/in error/);
  });

  it('keeps mismatched and missing as separate outcomes', () => {
    // A mismatch is a conversation about an amount; a missing row is a
    // conversation about existence. They go to different people.
    const r = reconcileGstr2b(
      [bill({ id: 'a', invoiceNumber: 'INV-1' }), bill({ id: 'b', invoiceNumber: 'INV-2' })],
      [portal({ invoiceNumber: 'INV-1', cgstAmount: 10, sgstAmount: 10 })],
    );
    expect(r.summary.mismatched).toBe(1);
    expect(r.summary.missingIn2b).toBe(1);
  });
});

describe('reconcileGstr2b: the money', () => {
  it('counts an undeclared bill as credit entirely at risk', () => {
    const r = reconcileGstr2b([bill()], []);
    expect(r.summary.creditAtRisk.toFixed(2)).toBe('180.00');
  });

  it('counts only our excess as at risk on a mismatch', () => {
    // Credit is limited to the supplier's declared figure, so an excess on
    // our side is the exposure.
    const r = reconcileGstr2b([bill()], [portal({ cgstAmount: 40, sgstAmount: 40 })]);
    expect(r.summary.creditAtRisk.toFixed(2)).toBe('100.00');
  });

  it('does not treat a supplier declaring MORE as credit at risk', () => {
    const r = reconcileGstr2b([bill()], [portal({ cgstAmount: 200, sgstAmount: 200 })]);
    expect(r.summary.creditAtRisk.toFixed(2)).toBe('0.00');
    expect(r.rows[0].notes[0]).toMatch(/entered in full/);
  });

  it('counts an unrecorded declared supply as unclaimed credit', () => {
    const r = reconcileGstr2b([], [portal()]);
    expect(r.summary.creditUnclaimed.toFixed(2)).toBe('180.00');
  });

  it('puts the biggest difference first', () => {
    // A reconciliation nobody reads to the end should put the money at the top.
    const r = reconcileGstr2b(
      [
        bill({ id: 'small', invoiceNumber: 'S-1', cgstAmount: 5, sgstAmount: 5 }),
        bill({ id: 'big', invoiceNumber: 'B-1', cgstAmount: 5000, sgstAmount: 5000 }),
      ],
      [],
    );
    expect(r.rows[0].invoiceNumber).toBe('B-1');
  });
});

describe('reconcileGstr2b: things worth saying even when the money ties', () => {
  it('passes on the portal saying the credit is ineligible', () => {
    const r = reconcileGstr2b([bill()], [portal({ itcEligible: false })]);
    expect(r.rows[0].status).toBe('MATCHED');
    expect(r.rows[0].notes.join(' ')).toMatch(/ineligible/);
  });

  it('says a bill with no supplier GSTIN can never be matched', () => {
    // 51 of 53 live vendors have no GSTIN, so this is the common case, and
    // "no match" there is a property of the data rather than a failure.
    const r = reconcileGstr2b([bill({ supplierGstin: null })], []);
    expect(r.rows[0].notes[0]).toMatch(/never be matched/);
  });

  it('flags an unrecognised place of supply on a 2B row', () => {
    const r = reconcileGstr2b([bill()], [portal({ placeOfSupply: '99XX' })]);
    expect(r.rows[0].notes.join(' ')).toMatch(/unrecognised place of supply/);
  });

  it('is empty and calm with nothing on either side', () => {
    const r = reconcileGstr2b([], []);
    expect(r.rows).toEqual([]);
    expect(r.summary.creditAtRisk.toFixed(2)).toBe('0.00');
  });
});
