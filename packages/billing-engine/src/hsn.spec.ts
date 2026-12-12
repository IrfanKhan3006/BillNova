import {
  HSN_DIGIT_THRESHOLD,
  HSN_STARTER_SET,
  checkHsn,
  hsnMessage,
  hsnRequirement,
  isKnownHsn,
} from './hsn';

describe('hsnRequirement', () => {
  it('asks 4 digits below the threshold', () => {
    expect(hsnRequirement(1000000).minDigits).toBe(4);
  });

  it('asks 6 digits above it', () => {
    expect(hsnRequirement(HSN_DIGIT_THRESHOLD + 1).minDigits).toBe(6);
  });

  it('treats the threshold itself as below, as the rule reads', () => {
    expect(hsnRequirement(HSN_DIGIT_THRESHOLD).minDigits).toBe(4);
  });

  it('asks 6 digits when turnover is unknown', () => {
    // The conservative direction: a 6-digit code satisfies a 4-digit
    // obligation, while 4 against a 6-digit obligation is a rejected return.
    expect(hsnRequirement(null).minDigits).toBe(6);
    expect(hsnRequirement(undefined).minDigits).toBe(6);
  });

  it('always flags that turnover alone cannot settle 8 digits', () => {
    // Notified goods and exports need 8 regardless. A caller must not read
    // minDigits: 4 as "4 is always fine".
    expect(hsnRequirement(1000).needsGoodsCheck).toBe(true);
    expect(hsnRequirement(999999999).needsGoodsCheck).toBe(true);
  });

  it('treats a zero turnover as below the threshold, not as unknown', () => {
    expect(hsnRequirement(0).minDigits).toBe(4);
  });
});

describe('checkHsn, on shape', () => {
  it('accepts the three legal lengths', () => {
    expect(checkHsn('6109').valid).toBe(true);
    expect(checkHsn('610910').valid).toBe(true);
    expect(checkHsn('61091000').valid).toBe(true);
  });

  it('strips the punctuation users copy off a rate notification', () => {
    expect(checkHsn('6109.10').code).toBe('610910');
    expect(checkHsn('6109 10').code).toBe('610910');
    expect(checkHsn('6109-10').code).toBe('610910');
  });

  it('refuses 2 digits, which is a chapter and not reportable', () => {
    expect(checkHsn('61').reason).toBe('BAD_LENGTH');
  });

  it('refuses 5 and 7 digits as typos', () => {
    expect(checkHsn('61091').reason).toBe('BAD_LENGTH');
    expect(checkHsn('6109100').reason).toBe('BAD_LENGTH');
  });

  it('refuses letters, which is how a SAC gets mistyped', () => {
    expect(checkHsn('SAC9954').reason).toBe('NON_NUMERIC');
  });

  it('refuses empty input with its own reason', () => {
    expect(checkHsn('').reason).toBe('EMPTY');
    expect(checkHsn('   ').reason).toBe('EMPTY');
    expect(checkHsn(null).reason).toBe('EMPTY');
    expect(checkHsn(undefined).reason).toBe('EMPTY');
  });
});

describe('checkHsn, on services', () => {
  it('marks a 99-prefixed code as a service', () => {
    expect(checkHsn('996511').isService).toBe(true);
  });

  it('does not mark goods as a service', () => {
    expect(checkHsn('6109').isService).toBe(false);
    // 9503 is toys. Starting with 9 is not starting with 99.
    expect(checkHsn('9503').isService).toBe(false);
  });
});

describe('checkHsn, against a digit obligation', () => {
  it('refuses a 4-digit code when 6 are required', () => {
    const check = checkHsn('6109', 6);
    expect(check.valid).toBe(false);
    expect(check.reason).toBe('TOO_FEW_DIGITS');
    // The code is still returned, so the message can quote it back.
    expect(check.code).toBe('6109');
  });

  it('accepts a 6-digit code when 4 are required, since more is allowed', () => {
    expect(checkHsn('610910', 4).valid).toBe(true);
  });

  it('accepts a code at exactly the required length', () => {
    expect(checkHsn('6109', 4).valid).toBe(true);
  });
});

describe('hsnMessage', () => {
  it('names the digit count it actually got', () => {
    expect(hsnMessage(checkHsn('61091'))).toContain('has 5');
  });

  it('names the obligation when the code is too short', () => {
    expect(hsnMessage(checkHsn('6109', 6), 6)).toContain('at least 6');
  });

  it('asks for a code when the field is empty', () => {
    expect(hsnMessage(checkHsn(''))).toMatch(/Enter an HSN/);
  });
});

describe('the starter set', () => {
  it('holds only well-formed codes', () => {
    for (const entry of HSN_STARTER_SET) {
      expect(checkHsn(entry.code).valid).toBe(true);
    }
  });

  it('holds no duplicates', () => {
    const codes = HSN_STARTER_SET.map((h) => h.code);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it('marks every SAC as a service and no goods code as one', () => {
    for (const entry of HSN_STARTER_SET) {
      expect(Boolean(entry.isService)).toBe(checkHsn(entry.code).isService);
    }
  });

  it('gives goods 4 digits and services 6, which is what each needs', () => {
    for (const entry of HSN_STARTER_SET) {
      expect(entry.code.length).toBe(entry.isService ? 6 : 4);
    }
  });
});

describe('isKnownHsn', () => {
  it('recognises a code from the starter set', () => {
    expect(isKnownHsn('4901')).toBe(true);
  });

  it('does not recognise a well-formed code outside it', () => {
    expect(isKnownHsn('8471')).toBe(false);
  });

  it('is not a validator, and the distinction is the point', () => {
    // The set is incomplete by design. A code absent from it must still pass
    // checkHsn, or most real codes would be refused.
    expect(isKnownHsn('8471')).toBe(false);
    expect(checkHsn('8471').valid).toBe(true);
  });
});
