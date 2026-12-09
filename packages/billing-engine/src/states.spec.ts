import {
  GST_STATES,
  checkGstin,
  describeStateCode,
  findStateByCode,
  isSelectableStateCode,
  resolveStateInput,
} from './states';
import { stateCodeFromGstin } from './gst';

describe('the GST state master', () => {
  it('holds every allotted code exactly once', () => {
    const codes = GST_STATES.map((s) => s.code);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it('holds no duplicate abbreviations, because the backfill resolves on them', () => {
    const abbrs = GST_STATES.map((s) => s.abbr);
    expect(new Set(abbrs).size).toBe(abbrs.length);
  });

  it('stores every code as two digits', () => {
    for (const state of GST_STATES) {
      expect(state.code).toMatch(/^\d{2}$/);
    }
  });

  it('does not carry 25, the retired Daman & Diu code', () => {
    // Merged into 26 in 2020. A document filed against 25 goes to a UT that
    // no longer exists, so this must fail validation rather than pass.
    expect(findStateByCode('25')).toBeNull();
  });

  it('carries 26 as the merged UT', () => {
    expect(findStateByCode('26')?.name).toContain('Daman');
    expect(findStateByCode('26')?.isUnionTerritory).toBe(true);
  });

  it('has no 28, which was Andhra Pradesh before the Telangana split', () => {
    expect(findStateByCode('28')).toBeNull();
  });
});

describe('findStateByCode', () => {
  it('pads a single digit, because a user types 7 for Delhi', () => {
    expect(findStateByCode('7')?.name).toBe('Delhi');
    expect(findStateByCode('07')?.name).toBe('Delhi');
  });

  it('tolerates surrounding whitespace from a paste', () => {
    expect(findStateByCode(' 27 ')?.abbr).toBe('MH');
  });

  it('refuses a code that is not allotted rather than inventing a state', () => {
    expect(findStateByCode('00')).toBeNull();
    expect(findStateByCode('40')).toBeNull();
    expect(findStateByCode('98')).toBeNull();
  });

  it('refuses non-numeric input', () => {
    expect(findStateByCode('MH')).toBeNull();
    expect(findStateByCode('')).toBeNull();
    expect(findStateByCode(null)).toBeNull();
    expect(findStateByCode(undefined)).toBeNull();
  });
});

describe('isSelectableStateCode', () => {
  it('accepts a real state', () => {
    expect(isSelectableStateCode('27')).toBe(true);
  });

  it('accepts Other Territory and Other Country, which returns do carry', () => {
    expect(isSelectableStateCode('96')).toBe(true);
    expect(isSelectableStateCode('97')).toBe(true);
  });

  it('refuses Centre Jurisdiction, which no tenant supplies to', () => {
    expect(findStateByCode('99')).not.toBeNull();
    expect(isSelectableStateCode('99')).toBe(false);
  });
});

describe('resolveStateInput, for the backfill and CSV import only', () => {
  it('takes the code', () => {
    expect(resolveStateInput('27')?.code).toBe('27');
  });

  it('takes the abbreviation, in any case', () => {
    expect(resolveStateInput('mh')?.code).toBe('27');
    expect(resolveStateInput('MH')?.code).toBe('27');
  });

  it('takes the name, however it is spaced or cased', () => {
    expect(resolveStateInput('Maharashtra')?.code).toBe('27');
    expect(resolveStateInput('  tamil   nadu ')?.code).toBe('33');
  });

  it('reads "and" and "&" as the same word', () => {
    // Users type both, and the master holds only one.
    expect(resolveStateInput('Jammu and Kashmir')?.code).toBe('01');
    expect(resolveStateInput('Jammu & Kashmir')?.code).toBe('01');
  });

  it('returns null rather than a nearest match', () => {
    expect(resolveStateInput('Maharastra')).toBeNull();
    expect(resolveStateInput('Bombay')).toBeNull();
    expect(resolveStateInput('XX')).toBeNull();
    expect(resolveStateInput('')).toBeNull();
    expect(resolveStateInput(null)).toBeNull();
  });
});

describe('describeStateCode', () => {
  it('reads back as a name and a code', () => {
    expect(describeStateCode('27')).toBe('Maharashtra (27)');
  });

  it('says Unknown for an unallotted code rather than printing it', () => {
    expect(describeStateCode('40')).toBe('Unknown');
    expect(describeStateCode(null)).toBe('Unknown');
  });
});

describe('checkGstin', () => {
  it('accepts a well-formed GSTIN and returns its state', () => {
    const result = checkGstin('27AAPFU0939F1ZV');
    expect(result.valid).toBe(true);
    expect(result.stateCode).toBe('27');
  });

  it('accepts lowercase and whitespace, as pasted', () => {
    expect(checkGstin('  27aapfu0939f1zv ').valid).toBe(true);
  });

  it('rejects the wrong length with a reason the user can act on', () => {
    expect(checkGstin('27AAPFU0939F1Z')).toEqual({
      valid: false,
      stateCode: null,
      reason: 'LENGTH',
    });
  });

  it('rejects a GSTIN whose state code is not allotted', () => {
    // Shape is perfect; 40 is not a state. Without the master this passes.
    expect(checkGstin('40AAPFU0939F1ZV')).toEqual({
      valid: false,
      stateCode: null,
      reason: 'STATE_NOT_ALLOTTED',
    });
  });

  it('rejects digits where the PAN letters belong', () => {
    expect(checkGstin('27AAPF00939F1ZV').reason).toBe('SHAPE');
  });

  it('does not validate the check digit, and says so by accepting a wrong one', () => {
    // Deliberate: the 15th character is a mod-36 checksum, and rejecting on it
    // would refuse a GSTIN a user has read correctly off a real invoice. The
    // portal is the authority. This test pins the decision so a later "fix"
    // has to argue with it.
    expect(checkGstin('27AAPFU0939F1ZZ').valid).toBe(true);
  });

  it('agrees with gst.ts on the state code for every state in the master', () => {
    // Two modules read the first two characters of a GSTIN. They must not
    // drift: resolveSupplyPlace uses one and the capture path uses the other.
    for (const state of GST_STATES) {
      const gstin = `${state.code}AAPFU0939F1ZV`;
      expect(checkGstin(gstin).stateCode).toBe(stateCodeFromGstin(gstin));
    }
  });
});
