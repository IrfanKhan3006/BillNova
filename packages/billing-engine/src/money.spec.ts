import {
  atLeastZero,
  compare,
  Decimal,
  equals,
  isZero,
  money,
  multiply,
  percentOf,
  roundToRupees,
  subtract,
  sum,
  toAmount,
  toFixedString,
  toNumber,
  toQuantity,
  toRupees,
} from './money';

describe('money', () => {
  it('reads numbers, strings and Decimals alike', () => {
    expect(toFixedString(money(118))).toBe('118.00');
    expect(toFixedString(money('118.004'))).toBe('118.00');
    expect(toFixedString(money(new Decimal('0.1')))).toBe('0.10');
  });

  it('treats absent values as zero', () => {
    expect(isZero(money(null))).toBe(true);
    expect(isZero(money(undefined))).toBe(true);
    expect(isZero(money(''))).toBe(true);
  });

  it('rejects a value that is present but not a number', () => {
    expect(() => money('abc')).toThrow();
    expect(() => money(Number.NaN)).toThrow(TypeError);
    expect(() => money(Number.POSITIVE_INFINITY)).toThrow(TypeError);
  });
});

describe('exact decimal arithmetic', () => {
  it('sums without floating-point drift', () => {
    // The whole reason this module exists.
    expect(0.1 + 0.2).not.toBe(0.3);
    expect(toFixedString(sum(0.1, 0.2))).toBe('0.30');
  });

  it('stays exact over a long sum where doubles would drift', () => {
    const tenPaise = Array.from({ length: 1000 }, () => 0.1);
    expect(toFixedString(sum(...tenPaise))).toBe('100.00');
  });

  it('subtracts exactly', () => {
    expect(toFixedString(subtract('1000.00', '999.99'))).toBe('0.01');
  });

  it('multiplies exactly', () => {
    expect(toFixedString(multiply('33.33', 3))).toBe('99.99');
  });

  it('computes a percentage without rounding the divide first', () => {
    expect(toFixedString(percentOf(100, 18))).toBe('18.00');
    expect(toFixedString(percentOf('99.99', 18))).toBe('18.00');
    expect(toFixedString(percentOf('0.01', 28))).toBe('0.00');
  });

  it('rounds half-up at paise, including on negatives', () => {
    expect(toFixedString(toAmount('1.005'))).toBe('1.01');
    expect(toFixedString(toAmount('1.004'))).toBe('1.00');
    expect(toFixedString(toAmount('-1.005'))).toBe('-1.01');
  });
});

describe('rupee rounding', () => {
  it('rounds .50 up, per invoicing convention', () => {
    expect(toRupees('100.50').toFixed(0)).toBe('101');
    expect(toRupees('100.49').toFixed(0)).toBe('100');
  });

  it('splits a total into the rounded figure and the difference', () => {
    const { exact, total, roundOff } = roundToRupees('117.9882');

    expect(toFixedString(exact)).toBe('117.99');
    expect(total.toFixed(0)).toBe('118');
    expect(toFixedString(roundOff)).toBe('0.01');
  });

  it('gives a negative difference when the total rounds down', () => {
    const { total, roundOff } = roundToRupees('286.20');

    expect(total.toFixed(0)).toBe('286');
    expect(toFixedString(roundOff)).toBe('-0.20');
  });

  it('always satisfies total === exact + roundOff', () => {
    for (const v of ['0', '0.01', '0.49', '0.50', '0.51', '117.9882',
                     '286.20', '13940.80', '-5.25', '999999.995']) {
      const { exact, total, roundOff } = roundToRupees(v);
      expect(equals(total, sum(exact, roundOff))).toBe(true);
    }
  });
});

describe('comparison and clamping', () => {
  it('compares at amount scale, so sub-paise noise is ignored', () => {
    expect(equals('1.000', '1.0000001')).toBe(true);
    expect(compare('1.00', '2.00')).toBe(-1);
    expect(compare('2.00', '1.00')).toBe(1);
    expect(compare('1.00', '1.00')).toBe(0);
  });

  it('clamps negatives to zero', () => {
    expect(toFixedString(atLeastZero('-5'))).toBe('0.00');
    expect(toFixedString(atLeastZero('5'))).toBe('5.00');
  });
});

describe('quantities', () => {
  it('keeps fractional units, which Int columns could not', () => {
    expect(toQuantity('1.5').toFixed(4)).toBe('1.5000');
    expect(toQuantity('0.25').toFixed(4)).toBe('0.2500');
    expect(toQuantity('0.12345').toFixed(4)).toBe('0.1235');
  });
});

describe('serialisation', () => {
  it('returns a number, not a string, so API responses keep their shape', () => {
    // Decimal's own toJSON yields a string; this is the guard against that
    // silently changing every response from 118 to "118".
    expect(toNumber('118.00')).toBe(118);
    expect(typeof toNumber('118.00')).toBe('number');
    expect(toNumber('0.01')).toBe(0.01);
  });

  it('round-trips paise exactly through a double', () => {
    for (const v of ['0.01', '0.10', '1.99', '13940.80', '99999999.99']) {
      expect(toFixedString(toNumber(v))).toBe(toFixedString(v));
    }
  });
});
