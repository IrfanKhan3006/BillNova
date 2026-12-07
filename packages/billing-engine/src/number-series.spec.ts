import {
  DEFAULT_PREFIXES,
  DOCUMENT_TYPES,
  fiscalYearLabel,
  formatDocumentNumber,
  isInFiscalYear,
} from './number-series';

describe('formatDocumentNumber', () => {
  it('reproduces the format the old hardcoded helper produced', () => {
    // The previous helper always did `${prefix}-${pad(counter, 5)}`, so
    // existing tenants must keep getting exactly this.
    expect(formatDocumentNumber(1, { prefix: 'INV' })).toBe('INV-00001');
    expect(formatDocumentNumber(74, { prefix: 'INV' })).toBe('INV-00074');
  });

  it('honours a custom separator and padding', () => {
    expect(
      formatDocumentNumber(7, { prefix: 'INV', separator: '/', padding: 3 }),
    ).toBe('INV/007');
  });

  it('grows a digit past the pad rather than wrapping into a collision', () => {
    expect(formatDocumentNumber(100000, { prefix: 'INV' })).toBe('INV-100000');
  });

  it('inserts a fiscal-year label so an annually reset series stays unambiguous', () => {
    expect(
      formatDocumentNumber(1, { prefix: 'INV', fiscalYearLabel: '26-27' }),
    ).toBe('INV-26-27-00001');
  });

  it('rejects a counter that is not a positive integer', () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => formatDocumentNumber(bad, { prefix: 'INV' })).toThrow(RangeError);
    }
  });
});

describe('Indian fiscal year', () => {
  it('runs April to March', () => {
    expect(fiscalYearLabel(new Date('2026-04-01T00:00:00Z'))).toBe('26-27');
    expect(fiscalYearLabel(new Date('2027-03-31T23:59:59Z'))).toBe('26-27');
  });

  it('puts 31 March and 1 April in different years', () => {
    // The boundary that a naive calendar-year implementation gets wrong.
    expect(fiscalYearLabel(new Date('2026-03-31T00:00:00Z'))).toBe('25-26');
    expect(fiscalYearLabel(new Date('2026-04-01T00:00:00Z'))).toBe('26-27');
  });

  it('spans the century boundary without producing a negative label', () => {
    expect(fiscalYearLabel(new Date('2099-04-01T00:00:00Z'))).toBe('99-00');
  });

  it('decides membership on the same boundaries', () => {
    expect(isInFiscalYear(new Date('2026-04-01T00:00:00Z'), 2026)).toBe(true);
    expect(isInFiscalYear(new Date('2027-03-31T23:59:59Z'), 2026)).toBe(true);
    expect(isInFiscalYear(new Date('2026-03-31T23:59:59Z'), 2026)).toBe(false);
    expect(isInFiscalYear(new Date('2027-04-01T00:00:00Z'), 2026)).toBe(false);
  });
});

describe('document types', () => {
  it('covers the Phase 1 voucher types the tenant columns had no room for', () => {
    for (const t of ['JOURNAL', 'CONTRA', 'RECEIPT', 'PAYMENT']) {
      expect(DOCUMENT_TYPES).toContain(t);
    }
  });

  it('has a default prefix for every type, so seeding cannot miss one', () => {
    for (const t of DOCUMENT_TYPES) {
      expect(DEFAULT_PREFIXES[t]).toBeTruthy();
    }
  });

  it('keeps the prefixes the tenant columns defaulted to', () => {
    expect(DEFAULT_PREFIXES.INVOICE).toBe('INV');
    expect(DEFAULT_PREFIXES.ADVANCE).toBe('ADV');
    expect(DEFAULT_PREFIXES.PURCHASE).toBe('PUR');
    expect(DEFAULT_PREFIXES.CHALLAN).toBe('DC');
  });
});
