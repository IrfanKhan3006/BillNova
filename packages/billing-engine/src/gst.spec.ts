import {
  B2C_LARGE_THRESHOLD,
  deriveSupplyType,
  normaliseStateCode,
  resolveSupplyPlace,
  splitTax,
  stateCodeFromGstin,
  sumTaxHeads,
} from './gst';
import { toAmount } from './money';

const n = (d: { toString(): string }) => Number(d.toString());

describe('stateCodeFromGstin', () => {
  it('takes the first two characters of a valid GSTIN', () => {
    expect(stateCodeFromGstin('27AAPFU0939F1ZV')).toBe('27');
    expect(stateCodeFromGstin('09AAACH0000A1Z5')).toBe('09');
  });

  it('is tolerant of whitespace and case', () => {
    expect(stateCodeFromGstin('  27aapfu0939f1zv  ')).toBe('27');
  });

  it('returns null rather than a wrong code for anything implausible', () => {
    // A wrong state code silently reclassifies a supply, which is worse than
    // not knowing: `resolveSupplyPlace` has a defined answer for not knowing.
    expect(stateCodeFromGstin(null)).toBeNull();
    expect(stateCodeFromGstin('')).toBeNull();
    expect(stateCodeFromGstin('27AAPFU0939F1Z')).toBeNull(); // 14 chars
    expect(stateCodeFromGstin('ABAAPFU0939F1ZV')).toBeNull(); // letters
    expect(stateCodeFromGstin('00AAPFU0939F1ZV')).toBeNull(); // not allotted
  });
});

describe('normaliseStateCode', () => {
  it('pads a single digit, which is how state codes are often typed', () => {
    expect(normaliseStateCode('9')).toBe('09');
    expect(normaliseStateCode('27')).toBe('27');
  });

  it('rejects anything that is not one or two digits', () => {
    expect(normaliseStateCode('MH')).toBeNull();
    expect(normaliseStateCode('270')).toBeNull();
    expect(normaliseStateCode('')).toBeNull();
    expect(normaliseStateCode(null)).toBeNull();
    expect(normaliseStateCode('00')).toBeNull();
  });
});

describe('resolveSupplyPlace', () => {
  it('is intra-state when the states match', () => {
    expect(
      resolveSupplyPlace({ supplierStateCode: '27', placeOfSupply: '27' }),
    ).toMatchObject({ isInterState: false, basis: 'STATES_MATCH' });
  });

  it('is inter-state when they differ', () => {
    expect(
      resolveSupplyPlace({ supplierStateCode: '27', placeOfSupply: '09' }),
    ).toMatchObject({ isInterState: true, basis: 'STATES_DIFFER' });
  });

  it('reads the state from a GSTIN when no code is given', () => {
    expect(
      resolveSupplyPlace({
        supplierGstin: '27AAPFU0939F1ZV',
        recipientGstin: '09AAPFU0939F1ZV',
      }),
    ).toMatchObject({
      supplierStateCode: '27',
      placeOfSupply: '09',
      isInterState: true,
    });
  });

  it('prefers an explicit place of supply over the recipient address', () => {
    // Goods delivered to a third state: the place of supply governs, not the
    // billing address.
    expect(
      resolveSupplyPlace({
        supplierStateCode: '27',
        placeOfSupply: '29',
        recipientStateCode: '27',
      }),
    ).toMatchObject({ placeOfSupply: '29', isInterState: true });
  });

  it('treats an export as inter-state, with no place of supply needed', () => {
    expect(
      resolveSupplyPlace({ supplierStateCode: '27', isExport: true }),
    ).toMatchObject({ isInterState: true, basis: 'EXPORT' });
  });

  it('defaults to intra-state when the place of supply is unknown, and says so', () => {
    // The default preserves the existing CGST+SGST behaviour for the live
    // tenants rather than reclassifying their local sales. `basis` is what
    // lets a GSTR-1 generator refuse to file the row.
    const resolved = resolveSupplyPlace({ supplierStateCode: '27' });
    expect(resolved).toMatchObject({ isInterState: false, basis: 'UNKNOWN' });

    expect(resolveSupplyPlace({ placeOfSupply: '27' })).toMatchObject({
      basis: 'UNKNOWN',
    });
  });
});

describe('deriveSupplyType', () => {
  it('is B2B whenever the recipient has a GSTIN, at any value', () => {
    expect(
      deriveSupplyType({
        recipientGstin: '09AAPFU0939F1ZV',
        isInterState: true,
        totalAmount: 100,
      }),
    ).toBe('B2B');
  });

  it('is EXPORT ahead of everything else', () => {
    expect(
      deriveSupplyType({
        recipientGstin: '09AAPFU0939F1ZV',
        isExport: true,
        isInterState: true,
      }),
    ).toBe('EXPORT');
  });

  it('is B2C_LARGE only above the threshold and only inter-state', () => {
    const over = B2C_LARGE_THRESHOLD + 1;

    expect(deriveSupplyType({ isInterState: true, totalAmount: over })).toBe(
      'B2C_LARGE',
    );
    // Exactly at the threshold is not above it.
    expect(
      deriveSupplyType({
        isInterState: true,
        totalAmount: B2C_LARGE_THRESHOLD,
      }),
    ).toBe('B2C_SMALL');
    // A local sale of any size is B2CS.
    expect(deriveSupplyType({ isInterState: false, totalAmount: over })).toBe(
      'B2C_SMALL',
    );
  });

  it('reports nil-rated and exempt supplies as themselves', () => {
    expect(deriveSupplyType({ isInterState: false, isNilRated: true })).toBe(
      'NIL_RATED',
    );
    expect(deriveSupplyType({ isInterState: false, isExempt: true })).toBe(
      'EXEMPT',
    );
  });
});

describe('splitTax', () => {
  it('puts the whole tax in IGST for an inter-state supply', () => {
    const heads = splitTax({ taxAmount: 18, taxRate: 18, isInterState: true });

    expect(n(heads.igstAmount)).toBe(18);
    expect(n(heads.igstRate)).toBe(18);
    expect(n(heads.cgstAmount)).toBe(0);
    expect(n(heads.sgstAmount)).toBe(0);
  });

  it('halves the rate and the amount for an intra-state supply', () => {
    const heads = splitTax({ taxAmount: 18, taxRate: 18, isInterState: false });

    expect(n(heads.cgstRate)).toBe(9);
    expect(n(heads.sgstRate)).toBe(9);
    expect(n(heads.cgstAmount)).toBe(9);
    expect(n(heads.sgstAmount)).toBe(9);
    expect(n(heads.igstAmount)).toBe(0);
  });

  it('halves an odd slab rate exactly', () => {
    // 5% -> 2.5% each, which Decimal(9,4) holds exactly.
    const heads = splitTax({ taxAmount: 5, taxRate: 5, isInterState: false });
    expect(n(heads.cgstRate)).toBe(2.5);
    expect(n(heads.sgstRate)).toBe(2.5);
  });

  it('gives the odd paisa to SGST rather than inventing one', () => {
    // 18.01 / 2 = 9.005. Rounding both halves would give 18.02 and a Trial
    // Balance that does not tie, so SGST takes the remainder.
    const heads = splitTax({ taxAmount: 18.01, isInterState: false });

    expect(n(heads.cgstAmount)).toBe(9.01);
    expect(n(heads.sgstAmount)).toBe(9);
    expect(n(heads.cgstAmount.plus(heads.sgstAmount))).toBe(18.01);
  });

  it('keeps cgst + sgst + igst === taxAmount for every awkward value', () => {
    // The invariant the ledger depends on. Every odd-paise value through a
    // range, both ways.
    for (let paise = 0; paise <= 2000; paise += 1) {
      const taxAmount = toAmount(paise / 100);

      for (const isInterState of [true, false]) {
        const h = splitTax({ taxAmount, taxRate: 18, isInterState });
        const total = h.cgstAmount.plus(h.sgstAmount).plus(h.igstAmount);

        expect(total.equals(taxAmount)).toBe(true);
      }
    }
  });

  it('carries cess through untouched on both paths', () => {
    // Cess is never split: it is its own head at its own rate.
    for (const isInterState of [true, false]) {
      const h = splitTax({
        taxAmount: 18,
        taxRate: 18,
        cessAmount: 1.23,
        cessRate: 12,
        isInterState,
      });
      expect(n(h.cessAmount)).toBe(1.23);
      expect(n(h.cessRate)).toBe(12);
    }
  });

  it('is all zeroes for an untaxed line', () => {
    const h = splitTax({ taxAmount: 0, taxRate: 0, isInterState: false });
    expect(
      [h.cgstAmount, h.sgstAmount, h.igstAmount, h.cessAmount].map(n),
    ).toEqual([0, 0, 0, 0]);
  });
});

describe('sumTaxHeads', () => {
  it('sums the lines, so the document agrees with its own HSN summary', () => {
    // Three lines whose halves each round differently; summing the split
    // lines is not the same as splitting the summed total, and the lines are
    // what a return is built from.
    const lines = [0.01, 0.03, 0.05].map((taxAmount) =>
      splitTax({ taxAmount, taxRate: 18, isInterState: false }),
    );

    const total = sumTaxHeads(lines);

    expect(n(total.cgstAmount)).toBe(0.01 + 0.02 + 0.03);
    expect(n(total.sgstAmount)).toBe(0 + 0.01 + 0.02);
    expect(n(total.cgstAmount.plus(total.sgstAmount))).toBe(0.09);
  });

  it('is zero for no lines', () => {
    const total = sumTaxHeads([]);
    expect([total.cgstAmount, total.sgstAmount, total.igstAmount].map(n)).toEqual(
      [0, 0, 0],
    );
  });
});
