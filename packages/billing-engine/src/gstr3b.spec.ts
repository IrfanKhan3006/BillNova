import { buildGstr1, type Gstr1Document } from './gstr1';
import { buildGstr3b } from './gstr3b';
import type { RegisterLine } from './registers';

function line(over: Partial<RegisterLine> = {}): RegisterLine {
  return {
    taxRate: 18,
    taxableValue: 1000,
    cgstAmount: 90,
    sgstAmount: 90,
    igstAmount: 0,
    cessAmount: 0,
    hsnCode: '6109',
    uqc: 'PCS',
    quantity: 1,
    documentId: 'd1',
    basis: 'STATES_MATCH',
    ...over,
  };
}

function gstr1Of(docs: Gstr1Document[]) {
  return buildGstr1({
    gstin: '27AAPFU0939F1ZV',
    stateCode: '27',
    from: new Date('2026-12-01'),
    to: new Date('2026-12-31'),
    documents: docs,
  });
}

function doc(over: Partial<Gstr1Document> = {}): Gstr1Document {
  return {
    id: 'd1',
    number: 'INV-001',
    date: new Date('2026-12-05'),
    recipientGstin: '27AALCS1234A1ZX',
    recipientName: 'A Buyer',
    placeOfSupply: '27',
    placeOfSupplyBasis: 'STATES_MATCH',
    isInterState: false,
    isExport: false,
    reverseCharge: false,
    supplyType: 'B2B',
    totalAmount: 1180,
    lines: [line()],
    kind: 'INVOICE',
    ...over,
  };
}

describe('buildGstr3b: outward side ties to GSTR-1', () => {
  it('takes outward tax from the GSTR-1 rather than recomputing it', () => {
    // Two code paths adding up the same invoices will eventually disagree,
    // and then the tenant has two returns that do not tie and no way to see
    // why. This test is the guarantee that they cannot drift.
    const g1 = gstr1Of([doc()]);
    const r = buildGstr3b({ gstr1: g1, inwardLines: [] });

    expect(r.outward.taxableValue.toFixed(2)).toBe(
      g1.totals.taxableValue.toFixed(2),
    );
    expect(r.outward.cgstAmount.toFixed(2)).toBe('90.00');
    expect(r.outward.sgstAmount.toFixed(2)).toBe('90.00');
  });

  it('reports nil, exempt and non-GST supplies together', () => {
    const g1 = gstr1Of([
      doc({ id: 'n', supplyType: 'NIL_RATED', totalAmount: 500 }),
      doc({ id: 'e', supplyType: 'EXEMPT', totalAmount: 300 }),
    ]);
    const r = buildGstr3b({ gstr1: g1, inwardLines: [] });
    expect(r.outwardNilExempt.toFixed(2)).toBe('800.00');
  });

  it('surfaces that it was built on an incomplete GSTR-1', () => {
    // A 3B built on an incomplete GSTR-1 understates liability. It must be
    // visible, not buried.
    const g1 = gstr1Of([
      doc({ id: 'ok' }),
      doc({ id: 'bad', placeOfSupplyBasis: 'UNKNOWN' }),
    ]);
    const r = buildGstr3b({ gstr1: g1, inwardLines: [] });
    expect(r.basedOnCompleteGstr1).toBe(false);
    expect(r.excludedFromGstr1).toBe(1);
  });

  it('says so when the GSTR-1 was complete', () => {
    const r = buildGstr3b({ gstr1: gstr1Of([doc()]), inwardLines: [] });
    expect(r.basedOnCompleteGstr1).toBe(true);
    expect(r.excludedFromGstr1).toBe(0);
  });
});

describe('buildGstr3b: input credit', () => {
  it('totals credit from the inward lines', () => {
    const r = buildGstr3b({
      gstr1: gstr1Of([doc()]),
      inwardLines: [line({ cgstAmount: 45, sgstAmount: 45 })],
    });
    expect(r.itcAvailable.cgstAmount.toFixed(2)).toBe('45.00');
    expect(r.itcNet.cgstAmount.toFixed(2)).toBe('45.00');
  });

  it('subtracts reversals from available credit', () => {
    const r = buildGstr3b({
      gstr1: gstr1Of([doc()]),
      inwardLines: [line({ cgstAmount: 45, sgstAmount: 45 })],
      reversalLines: [line({ cgstAmount: 10, sgstAmount: 10 })],
    });
    expect(r.itcReversed.cgstAmount.toFixed(2)).toBe('10.00');
    expect(r.itcNet.cgstAmount.toFixed(2)).toBe('35.00');
  });

  it('does not decide eligibility itself', () => {
    // Blocked credits under 17(5) are a judgement about the purchase, not
    // arithmetic. With no reversals passed, nothing is reversed.
    const r = buildGstr3b({
      gstr1: gstr1Of([doc()]),
      inwardLines: [line({ cgstAmount: 45, sgstAmount: 45 })],
    });
    expect(r.itcReversed.cgstAmount.toFixed(2)).toBe('0.00');
  });
});

describe('buildGstr3b: what is payable', () => {
  it('pays the shortfall when credit is less than liability', () => {
    const r = buildGstr3b({
      gstr1: gstr1Of([doc()]), // 90 cgst + 90 sgst
      inwardLines: [line({ cgstAmount: 40, sgstAmount: 40 })],
    });
    expect(r.payable.cgstAmount.toFixed(2)).toBe('50.00');
    expect(r.payable.sgstAmount.toFixed(2)).toBe('50.00');
    expect(r.creditBalance.cgstAmount.toFixed(2)).toBe('0.00');
  });

  it('pays nothing and carries the balance when credit exceeds liability', () => {
    const r = buildGstr3b({
      gstr1: gstr1Of([doc()]),
      inwardLines: [line({ cgstAmount: 200, sgstAmount: 200 })],
    });
    expect(r.payable.cgstAmount.toFixed(2)).toBe('0.00');
    expect(r.creditBalance.cgstAmount.toFixed(2)).toBe('110.00');
  });

  it('never reports a negative payable', () => {
    // A negative here would read as a refund, which this return does not
    // claim. Excess credit is a balance, not money back.
    const r = buildGstr3b({
      gstr1: gstr1Of([doc()]),
      inwardLines: [line({ cgstAmount: 5000, sgstAmount: 5000 })],
    });
    expect(Number(r.payable.cgstAmount)).toBeGreaterThanOrEqual(0);
    expect(Number(r.payable.sgstAmount)).toBeGreaterThanOrEqual(0);
  });

  it('offsets exactly, leaving neither payable nor balance', () => {
    const r = buildGstr3b({
      gstr1: gstr1Of([doc()]),
      inwardLines: [line({ cgstAmount: 90, sgstAmount: 90 })],
    });
    expect(r.payable.cgstAmount.toFixed(2)).toBe('0.00');
    expect(r.creditBalance.cgstAmount.toFixed(2)).toBe('0.00');
  });

  it('keeps the heads separate, and does not cross-utilise', () => {
    // A deliberate limit: the statutory order lets IGST credit spill onto
    // CGST and then SGST, which changes the cash split but not the total.
    // Implementing it half-way would produce an authoritative-looking wrong
    // figure, so the head-wise position is reported and the portal does the
    // cross-utilisation. This test pins the decision.
    const r = buildGstr3b({
      gstr1: gstr1Of([doc()]), // 90 cgst, 90 sgst, 0 igst
      inwardLines: [line({ igstAmount: 500, cgstAmount: 0, sgstAmount: 0 })],
    });
    expect(r.payable.cgstAmount.toFixed(2)).toBe('90.00');
    expect(r.creditBalance.igstAmount.toFixed(2)).toBe('500.00');
  });

  it('handles an inter-state liability against IGST credit', () => {
    const g1 = gstr1Of([
      doc({
        isInterState: true,
        placeOfSupplyBasis: 'STATES_DIFFER',
        placeOfSupply: '29',
        lines: [line({ cgstAmount: 0, sgstAmount: 0, igstAmount: 180 })],
      }),
    ]);
    const r = buildGstr3b({
      gstr1: g1,
      inwardLines: [line({ cgstAmount: 0, sgstAmount: 0, igstAmount: 100 })],
    });
    expect(r.outward.igstAmount.toFixed(2)).toBe('180.00');
    expect(r.payable.igstAmount.toFixed(2)).toBe('80.00');
  });

  it('is all zeroes for a period with nothing in it', () => {
    const r = buildGstr3b({ gstr1: gstr1Of([]), inwardLines: [] });
    expect(r.outward.taxableValue.toFixed(2)).toBe('0.00');
    expect(r.payable.cgstAmount.toFixed(2)).toBe('0.00');
    expect(r.basedOnCompleteGstr1).toBe(true);
  });
});
