import { Prisma } from '@prisma/client';

/**
 * Money and quantity arithmetic for the accounting engine.
 *
 * Why this exists: amounts were `Float` (IEEE-754 double) throughout. Binary
 * floating point cannot represent 0.1 exactly, so sums drift -- `0.1 + 0.2`
 * is `0.30000000000000004`. Double-entry bookkeeping requires
 * `sum(debits) === sum(credits)` *exactly*; a Trial Balance showing a
 * residual of 1e-9 is the first thing an accountant rejects.
 *
 * Every monetary value therefore moves through `Decimal`, which is
 * base-10 and exact for the scales we store. See docs/ACCOUNTING_ROADMAP.md
 * section 3 (F1).
 *
 * Scales, matching the database columns:
 *   amounts     Decimal(18,2)  -- paise
 *   quantities  Decimal(18,4)  -- fractional units (1.5 kg, 0.25 ltr)
 *   rates       Decimal(9,4)   -- tax and discount percentages
 */

export type Decimal = Prisma.Decimal;
export const Decimal = Prisma.Decimal;

/** Anything that can be read as a money value. */
export type MoneyInput = Prisma.Decimal | number | string | null | undefined;

export const AMOUNT_SCALE = 2;
export const QUANTITY_SCALE = 4;
export const RATE_SCALE = 4;

/** Decimal's half-up rounding, i.e. 0.5 rounds away from zero. */
const HALF_UP = Decimal.ROUND_HALF_UP;

export const ZERO: Decimal = new Decimal(0);

/**
 * Reads any supported input as a Decimal. `null` and `undefined` become zero,
 * which is what every call site wants for an absent amount.
 *
 * @throws if the value is present but not a finite number.
 */
export function money(value: MoneyInput): Decimal {
  if (value === null || value === undefined || value === '') return ZERO;

  const d = value instanceof Decimal ? value : new Decimal(value);

  if (!d.isFinite()) {
    throw new TypeError(`Not a finite money value: ${String(value)}`);
  }

  return d;
}

/** Rounds to paise (2dp), half-up. Use before storing or comparing an amount. */
export function toAmount(value: MoneyInput): Decimal {
  return money(value).toDecimalPlaces(AMOUNT_SCALE, HALF_UP);
}

/** Rounds to the quantity scale (4dp), half-up. */
export function toQuantity(value: MoneyInput): Decimal {
  return money(value).toDecimalPlaces(QUANTITY_SCALE, HALF_UP);
}

/** Rounds to the rate scale (4dp), half-up. */
export function toRate(value: MoneyInput): Decimal {
  return money(value).toDecimalPlaces(RATE_SCALE, HALF_UP);
}

/** Sums any number of values at amount scale. Empty sum is zero. */
export function sum(...values: MoneyInput[]): Decimal {
  return toAmount(
    values.reduce<Decimal>((acc, v) => acc.plus(money(v)), ZERO),
  );
}

/** `a - b`, at amount scale. */
export function subtract(a: MoneyInput, b: MoneyInput): Decimal {
  return toAmount(money(a).minus(money(b)));
}

/** `amount * multiplier`, at amount scale. */
export function multiply(amount: MoneyInput, multiplier: MoneyInput): Decimal {
  return toAmount(money(amount).times(money(multiplier)));
}

/**
 * `amount * percent / 100`, at amount scale -- tax and discount.
 * Kept as one operation so the division never rounds before the multiply.
 */
export function percentOf(amount: MoneyInput, percent: MoneyInput): Decimal {
  return toAmount(money(amount).times(money(percent)).dividedBy(100));
}

/** Rounds to whole rupees, half-up. The grand-total convention on a bill. */
export function toRupees(value: MoneyInput): Decimal {
  return money(value).toDecimalPlaces(0, HALF_UP);
}

/**
 * Splits an amount into the rupee-rounded total and the difference that
 * rounding introduced, which the posting layer books to a Round Off ledger.
 *
 * Always: `total === exact + roundOff`.
 */
export function roundToRupees(value: MoneyInput): {
  exact: Decimal;
  total: Decimal;
  roundOff: Decimal;
} {
  const exact = toAmount(value);
  const total = toRupees(exact);
  return { exact, total, roundOff: subtract(total, exact) };
}

export function isZero(value: MoneyInput): boolean {
  return money(value).isZero();
}

export function isNegative(value: MoneyInput): boolean {
  return money(value).isNegative();
}

/** Exact equality at amount scale. Never compare amounts with `===`. */
export function equals(a: MoneyInput, b: MoneyInput): boolean {
  return toAmount(a).equals(toAmount(b));
}

/** `-1`, `0` or `1`, comparing at amount scale. */
export function compare(a: MoneyInput, b: MoneyInput): -1 | 0 | 1 {
  return toAmount(a).comparedTo(toAmount(b)) as -1 | 0 | 1;
}

export function max(...values: MoneyInput[]): Decimal {
  return values
    .map(money)
    .reduce((a, b) => (a.greaterThan(b) ? a : b), money(values[0]));
}

export function min(...values: MoneyInput[]): Decimal {
  return values
    .map(money)
    .reduce((a, b) => (a.lessThan(b) ? a : b), money(values[0]));
}

/** Clamps to zero or above. Replaces `Math.max(0, x)` on amounts. */
export function atLeastZero(value: MoneyInput): Decimal {
  const d = money(value);
  return d.isNegative() ? ZERO : toAmount(d);
}

/**
 * Serialises an amount for an API response or a view.
 *
 * Decimal's own `toJSON` yields a string, which would silently change every
 * API response from `118` to `"118"` and break arithmetic in the web app. We
 * return a `number` instead: amounts are at most 2dp and well inside the
 * 2^53 range where a double is exact for paise, so no precision is lost on
 * the way out. Precision matters in storage and arithmetic, and that is
 * exactly where `Decimal` is kept.
 */
export function toNumber(value: MoneyInput): number {
  return toAmount(value).toNumber();
}

/** Fixed-2dp string, for display and for exact text comparison in tests. */
export function toFixedString(value: MoneyInput): string {
  return toAmount(value).toFixed(AMOUNT_SCALE);
}
