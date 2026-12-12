import { UQCS, describeUqc, isUqc, toUqc } from './uqc';

describe('the UQC master', () => {
  it('holds every code exactly once', () => {
    const codes = UQCS.map((u) => u.code);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it('holds codes of exactly three characters, as the portal requires', () => {
    for (const uqc of UQCS) {
      expect(uqc.code).toMatch(/^[A-Z]{3}$/);
    }
  });
});

describe('toUqc, on the units this product actually holds', () => {
  // The five values live on 46 products, 9 Dec 2026. Two of them were being
  // emitted as invalid UQCs before this module existed.
  it('maps KG to KGS, which is the bug that prompted this', () => {
    expect(toUqc('KG')).toBe('KGS');
  });

  it('passes PCS, LTR, BOX and MTR through, because they are already codes', () => {
    expect(toUqc('PCS')).toBe('PCS');
    expect(toUqc('LTR')).toBe('LTR');
    expect(toUqc('BOX')).toBe('BOX');
    expect(toUqc('MTR')).toBe('MTR');
  });
});

describe('toUqc, on what a free-text field collects', () => {
  it('reads the many spellings of a piece as one code', () => {
    for (const input of ['pc', 'PCE', 'piece', 'Pieces', 'ea', 'each']) {
      expect(toUqc(input)).toBe('PCS');
    }
  });

  it('reads the many spellings of a litre as one code', () => {
    for (const input of ['l', 'LT', 'ltrs', 'litre', 'Liters']) {
      expect(toUqc(input)).toBe('LTR');
    }
  });

  it('distinguishes numbers from units, which are different codes', () => {
    expect(toUqc('nos')).toBe('NOS');
    expect(toUqc('units')).toBe('UNT');
  });

  it('is case-insensitive and tolerates whitespace', () => {
    expect(toUqc('  kgs  ')).toBe('KGS');
    expect(toUqc('kG')).toBe('KGS');
  });

  it('treats a trailing full stop as punctuation', () => {
    expect(toUqc('KG.')).toBe('KGS');
    expect(toUqc('no.')).toBe('NOS');
    expect(toUqc('PCS.')).toBe('PCS');
  });

  it('does not confuse a gram with a kilogram', () => {
    expect(toUqc('g')).toBe('GMS');
    expect(toUqc('gm')).toBe('GMS');
    expect(toUqc('kg')).toBe('KGS');
  });

  it('does not confuse a millilitre with a litre', () => {
    expect(toUqc('ml')).toBe('MLT');
    expect(toUqc('l')).toBe('LTR');
  });
});

describe('toUqc, on what it must refuse', () => {
  it('returns null for an unmapped unit rather than guessing', () => {
    // A wrong UQC is filed and mismatches at the buyer's end months later;
    // a null is refused by the generator and fixed. Null is the safe answer.
    expect(toUqc('bora')).toBeNull();
    expect(toUqc('katta')).toBeNull();
    expect(toUqc('xyz')).toBeNull();
  });

  it('returns null for empty and absent input', () => {
    expect(toUqc('')).toBeNull();
    expect(toUqc('   ')).toBeNull();
    expect(toUqc(null)).toBeNull();
    expect(toUqc(undefined)).toBeNull();
  });

  it('never maps an unknown unit to OTH', () => {
    // OTH passes portal validation while saying nothing true. It must be a
    // deliberate choice by a human, never a fallback.
    const unknowns = ['bora', 'katta', 'thaan', 'bundle-of-5'];
    for (const unit of unknowns) {
      expect(toUqc(unit)).not.toBe('OTH');
    }
  });

  it('maps OTH to itself when someone has explicitly chosen it', () => {
    expect(toUqc('OTH')).toBe('OTH');
  });
});

describe('isUqc', () => {
  it('accepts a statutory code', () => {
    expect(isUqc('KGS')).toBe(true);
    expect(isUqc('pcs')).toBe(true);
  });

  it('rejects a unit that is only an alias, not a code', () => {
    // "KG" is what users type; it is not what a return may carry.
    expect(isUqc('KG')).toBe(false);
    expect(isUqc('')).toBe(false);
    expect(isUqc(null)).toBe(false);
  });
});

describe('describeUqc', () => {
  it('reads back as code and label', () => {
    expect(describeUqc('KGS')).toBe('KGS — Kilograms');
  });

  it('is empty for an unknown code rather than echoing it', () => {
    expect(describeUqc('KG')).toBe('');
    expect(describeUqc(null)).toBe('');
  });
});
