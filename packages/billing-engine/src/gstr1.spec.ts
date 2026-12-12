import { buildGstr1, toPortalJson, type Gstr1Document } from './gstr1';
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

function doc(over: Partial<Gstr1Document> = {}): Gstr1Document {
  return {
    id: 'd1',
    number: 'INV-001',
    date: new Date('2026-12-05'),
    recipientGstin: null,
    recipientName: 'Walk-in',
    placeOfSupply: '27',
    placeOfSupplyBasis: 'STATES_MATCH',
    isInterState: false,
    isExport: false,
    reverseCharge: false,
    supplyType: 'B2C_SMALL',
    totalAmount: 1180,
    lines: [line()],
    kind: 'INVOICE',
    ...over,
  };
}

const base = {
  gstin: '27AAPFU0939F1ZV',
  stateCode: '27',
  from: new Date('2026-12-01'),
  to: new Date('2026-12-31'),
};

describe('buildGstr1: which table a supply lands in', () => {
  it('puts a registered recipient in B2B, invoice-wise', () => {
    const r = buildGstr1({
      ...base,
      documents: [doc({ recipientGstin: '27AALCS1234A1ZX' })],
    });
    expect(r.b2b).toHaveLength(1);
    expect(r.b2b[0].number).toBe('INV-001');
    expect(r.b2cs).toHaveLength(0);
  });

  it('consolidates an unregistered local sale into B2CS, with no invoice number', () => {
    // The portal does not want 300 retail bills; sending them invoice-wise is
    // rejected outright.
    const r = buildGstr1({
      ...base,
      documents: [
        doc({ id: 'a', number: 'INV-001' }),
        doc({ id: 'b', number: 'INV-002' }),
      ],
    });
    expect(r.b2b).toHaveLength(0);
    expect(r.b2cs).toHaveLength(1);
    expect(r.b2cs[0].taxableValue.toFixed(2)).toBe('2000.00');
    expect(JSON.stringify(r.b2cs)).not.toContain('INV-001');
  });

  it('splits B2CS by place of supply and by rate', () => {
    const r = buildGstr1({
      ...base,
      documents: [
        doc({ id: 'a', placeOfSupply: '27' }),
        doc({ id: 'b', placeOfSupply: '29', isInterState: true, placeOfSupplyBasis: 'STATES_DIFFER' }),
        doc({ id: 'c', placeOfSupply: '27', lines: [line({ taxRate: 5 })] }),
      ],
    });
    expect(r.b2cs).toHaveLength(3);
  });

  it('puts a large unregistered inter-state sale in B2CL, invoice-wise', () => {
    const r = buildGstr1({
      ...base,
      documents: [
        doc({
          isInterState: true,
          placeOfSupplyBasis: 'STATES_DIFFER',
          placeOfSupply: '29',
          totalAmount: 300000,
        }),
      ],
    });
    expect(r.b2cl).toHaveLength(1);
    expect(r.b2cs).toHaveLength(0);
  });

  it('keeps a 2.5-lakh sale in B2CS, because the rule says exceeding', () => {
    // Exactly at the threshold is not above it. An off-by-one here misfiles
    // every invoice at the boundary.
    const r = buildGstr1({
      ...base,
      documents: [
        doc({
          isInterState: true,
          placeOfSupplyBasis: 'STATES_DIFFER',
          placeOfSupply: '29',
          totalAmount: 250000,
        }),
      ],
    });
    expect(r.b2cl).toHaveLength(0);
    expect(r.b2cs).toHaveLength(1);
  });

  it('keeps a large LOCAL unregistered sale in B2CS, not B2CL', () => {
    // B2CL is inter-state only. Value alone does not promote it.
    const r = buildGstr1({
      ...base,
      documents: [doc({ totalAmount: 900000 })],
    });
    expect(r.b2cl).toHaveLength(0);
    expect(r.b2cs).toHaveLength(1);
  });

  it('puts exports in EXP', () => {
    const r = buildGstr1({
      ...base,
      documents: [
        doc({ isExport: true, placeOfSupplyBasis: 'EXPORT', placeOfSupply: null }),
      ],
    });
    expect(r.exp).toHaveLength(1);
  });

  it('routes notes to CDNR when registered and CDNUR when not', () => {
    const r = buildGstr1({
      ...base,
      documents: [
        doc({
          id: 'c1',
          kind: 'CREDIT_NOTE',
          number: 'CN-1',
          recipientGstin: '27AALCS1234A1ZX',
          originalNumber: 'INV-001',
        }),
        doc({ id: 'c2', kind: 'CREDIT_NOTE', number: 'CN-2', recipientGstin: null }),
      ],
    });
    expect(r.cdnr).toHaveLength(1);
    expect(r.cdnr[0].noteType).toBe('C');
    expect(r.cdnr[0].originalNumber).toBe('INV-001');
    expect(r.cdnur).toHaveLength(1);
  });

  it('marks a debit note as D', () => {
    const r = buildGstr1({
      ...base,
      documents: [
        doc({ kind: 'DEBIT_NOTE', recipientGstin: '27AALCS1234A1ZX' }),
      ],
    });
    expect(r.cdnr[0].noteType).toBe('D');
  });

  it('sends nil-rated and exempt supplies to the NIL table by value', () => {
    const r = buildGstr1({
      ...base,
      documents: [
        doc({ id: 'n', supplyType: 'NIL_RATED', totalAmount: 500 }),
        doc({ id: 'e', supplyType: 'EXEMPT', totalAmount: 300 }),
      ],
    });
    expect(r.nil.nilRated.toFixed(2)).toBe('500.00');
    expect(r.nil.exempted.toFixed(2)).toBe('300.00');
    expect(r.b2cs).toHaveLength(0);
  });
});

describe('buildGstr1: refusing rather than guessing', () => {
  it('excludes a document whose place of supply was never determined', () => {
    // The single most important behaviour here. 76 live documents are in this
    // state; filing them as intra-state understates IGST and surfaces in the
    // buyer's GSTR-2B months later.
    const r = buildGstr1({
      ...base,
      documents: [doc({ placeOfSupplyBasis: 'UNKNOWN' })],
    });
    expect(r.b2cs).toHaveLength(0);
    expect(r.excluded).toHaveLength(1);
    expect(r.excluded[0].reason).toBe('PLACE_OF_SUPPLY_UNKNOWN');
    expect(r.complete).toBe(false);
  });

  it('still files an export with no place of supply', () => {
    // There is no state to be "within", so UNKNOWN does not apply.
    const r = buildGstr1({
      ...base,
      documents: [
        doc({ isExport: true, placeOfSupplyBasis: 'EXPORT', placeOfSupply: null }),
      ],
    });
    expect(r.exp).toHaveLength(1);
    expect(r.excluded).toHaveLength(0);
  });

  it('excludes a document carrying a rate no slab allows', () => {
    const r = buildGstr1({
      ...base,
      documents: [doc({ lines: [line({ taxRate: 10 })] })],
    });
    expect(r.excluded[0].reason).toBe('NON_STATUTORY_RATE');
    expect(r.excluded[0].detail).toContain('10%');
  });

  it('accepts 0.25 and 3 per cent, which look like typos and are not', () => {
    const r = buildGstr1({
      ...base,
      documents: [
        doc({ id: 'a', lines: [line({ taxRate: 0.25 })] }),
        doc({ id: 'b', lines: [line({ taxRate: 3 })] }),
      ],
    });
    expect(r.excluded).toHaveLength(0);
  });

  it('never throws on bad data, it reports it', () => {
    // A generator that throws says "failed" and nothing else. This one files
    // what it can and hands back what it could not.
    expect(() =>
      buildGstr1({
        ...base,
        documents: [
          doc({ id: 'bad', placeOfSupplyBasis: 'UNKNOWN' }),
          doc({ id: 'good', recipientGstin: '27AALCS1234A1ZX' }),
        ],
      }),
    ).not.toThrow();

    const r = buildGstr1({
      ...base,
      documents: [
        doc({ id: 'bad', placeOfSupplyBasis: 'UNKNOWN' }),
        doc({ id: 'good', number: 'INV-9', recipientGstin: '27AALCS1234A1ZX' }),
      ],
    });
    expect(r.b2b).toHaveLength(1);
    expect(r.excluded).toHaveLength(1);
  });

  it('is complete only when nothing was excluded', () => {
    const clean = buildGstr1({ ...base, documents: [doc()] });
    expect(clean.complete).toBe(true);
  });
});

describe('buildGstr1: totals', () => {
  it('totals what is filed, not what was offered', () => {
    // A total including excluded documents would not tie to the tables
    // beneath it, and the portal checks exactly that.
    const r = buildGstr1({
      ...base,
      documents: [
        doc({ id: 'ok', recipientGstin: '27AALCS1234A1ZX' }),
        doc({ id: 'no', placeOfSupplyBasis: 'UNKNOWN' }),
      ],
    });
    expect(r.totals.taxableValue.toFixed(2)).toBe('1000.00');
    expect(r.totals.cgstAmount.toFixed(2)).toBe('90.00');
    expect(r.totals.documentCount).toBe(1);
  });

  it('includes B2CS in the totals', () => {
    const r = buildGstr1({ ...base, documents: [doc()] });
    expect(r.totals.taxableValue.toFixed(2)).toBe('1000.00');
  });

  it('groups a document with two rates into two rate rows', () => {
    const r = buildGstr1({
      ...base,
      documents: [
        doc({
          recipientGstin: '27AALCS1234A1ZX',
          lines: [line({ taxRate: 5, taxableValue: 100, cgstAmount: 2.5, sgstAmount: 2.5 }), line()],
        }),
      ],
    });
    expect(r.b2b[0].rates).toHaveLength(2);
    expect(r.b2b[0].rates[0].rate).toBe(5);
  });

  it('excludes unfilable HSN rows from the summary it will send', () => {
    const r = buildGstr1({
      ...base,
      documents: [doc({ lines: [line({ hsnCode: null })] })],
    });
    expect(r.hsn.unfilableRows).toBe(1);
  });
});

describe('toPortalJson', () => {
  it('groups B2B by counterparty GSTIN, as the portal reads it', () => {
    const r = buildGstr1({
      ...base,
      documents: [
        doc({ id: 'a', number: 'INV-1', recipientGstin: '27AALCS1234A1ZX' }),
        doc({ id: 'b', number: 'INV-2', recipientGstin: '27AALCS1234A1ZX' }),
        doc({ id: 'c', number: 'INV-3', recipientGstin: '29ZZLCS1234A1ZX' }),
      ],
    });
    const json = toPortalJson(r, { fp: '122026' }) as any;
    expect(json.b2b).toHaveLength(2);
    const first = json.b2b.find((e: any) => e.ctin === '27AALCS1234A1ZX');
    expect(first.inv).toHaveLength(2);
  });

  it('writes dates as dd-mm-yyyy, which is what the utility wants', () => {
    const r = buildGstr1({
      ...base,
      documents: [doc({ recipientGstin: '27AALCS1234A1ZX', date: new Date('2026-12-05') })],
    });
    const json = toPortalJson(r, { fp: '122026' }) as any;
    expect(json.b2b[0].inv[0].idt).toBe('05-12-2026');
  });

  it('writes amounts as numbers to two decimals', () => {
    const r = buildGstr1({
      ...base,
      documents: [doc({ recipientGstin: '27AALCS1234A1ZX' })],
    });
    const json = toPortalJson(r, { fp: '122026' }) as any;
    const itm = json.b2b[0].inv[0].itms[0].itm_det;
    expect(itm.txval).toBe(1000);
    expect(itm.camt).toBe(90);
    expect(typeof itm.txval).toBe('number');
  });

  it('spells the reverse-charge flag as Y or N', () => {
    const r = buildGstr1({
      ...base,
      documents: [
        doc({ recipientGstin: '27AALCS1234A1ZX', reverseCharge: true }),
      ],
    });
    const json = toPortalJson(r, { fp: '122026' }) as any;
    expect(json.b2b[0].inv[0].rchrg).toBe('Y');
  });

  it('omits unfilable rows from the HSN block rather than blanking them', () => {
    const r = buildGstr1({
      ...base,
      documents: [
        doc({
          recipientGstin: '27AALCS1234A1ZX',
          lines: [line({ hsnCode: null }), line({ hsnCode: '6109' })],
        }),
      ],
    });
    const json = toPortalJson(r, { fp: '122026' }) as any;
    expect(json.hsn.data).toHaveLength(1);
    expect(json.hsn.data[0].hsn_sc).toBe('6109');
  });

  it('sends an empty export block rather than a null one', () => {
    const r = buildGstr1({ ...base, documents: [doc()] });
    const json = toPortalJson(r, { fp: '122026' }) as any;
    expect(json.exp).toEqual([]);
  });

  it('carries the filing period and the GSTIN', () => {
    const r = buildGstr1({ ...base, documents: [doc()] });
    const json = toPortalJson(r, { fp: '122026' }) as any;
    expect(json.fp).toBe('122026');
    expect(json.gstin).toBe('27AAPFU0939F1ZV');
  });
});
