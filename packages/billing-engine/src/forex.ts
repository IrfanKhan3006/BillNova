import {
  Decimal,
  MoneyInput,
  ZERO,
  compare,
  isZero,
  money,
  subtract,
  toAmount,
} from './money';

/**
 * Foreign-currency transactions (roadmap Phase 4).
 *
 * THE ONE DECISION EVERYTHING ELSE FOLLOWS FROM: THE BOOKS ARE IN RUPEES.
 *
 * An Indian SMB's functional currency is INR. Every journal line, every
 * statement, every GST return is in rupees, and a Trial Balance that mixes
 * currencies is not a Trial Balance. So a foreign-currency document is
 * *recorded* in rupees at the rate on its date, and the foreign amount it was
 * agreed in is carried alongside as a fact about the document -- what the
 * customer owes in their currency, and what goes on the printed bill.
 *
 * Concretely, in the database: every existing money column keeps meaning
 * rupees, unchanged. This is not a stylistic choice. Sixteen live tenants, a
 * hundred-odd reports and three GST returns read those columns as rupees; a
 * column that sometimes holds dollars would make every one of them silently
 * sum dollars into rupee totals, and nothing would crash. A wrong figure that
 * ties is worse than a crash.
 *
 * WHAT IS ACTUALLY HARD HERE, AND IT IS NOT THE MULTIPLICATION
 *
 * A receivable is recorded at the rate on the invoice date and stays there.
 * When the customer pays, the rate has moved. USD 1,000 invoiced at 83.00 is
 * a receivable of 83,000; paid when the rate is 84.50 it brings in 84,500. The
 * extra 1,500 is **not** more sales -- the sale was 83,000 and the GST on it
 * was charged on 83,000, and restating it would mean amending a filed return.
 * It is an exchange gain: a separate line in the P&L, under AS 11 / Ind AS 21.
 *
 * Getting this wrong is the classic failure. Posting the difference to Sales
 * makes revenue disagree with the GSTR-1 for no visible reason. Leaving the
 * receivable short makes the customer look like they still owe 1,500 forever,
 * and an ageing report that nobody can clear is how a ledger stops being
 * trusted.
 *
 * WHICH RATE, WHICH DATE -- THEY ARE NOT THE SAME QUESTION
 *
 * `RateSource` exists because an export invoice has two legally distinct rates
 * attached to it and using one where the other belongs is a filing error, not
 * a rounding error:
 *
 *   * CBIC -- the rate notified by the Board under Rule 34 of the CGST Rules,
 *     which is what the *taxable value* on a GST return must be converted at.
 *     It is fixed for a period and is usually not the rate anyone trades at.
 *   * RBI / BANK -- the reference or actual dealt rate, which is what the
 *     *books* and the receivable are recorded at.
 *
 * They differ, routinely. This module does not choose between them; it records
 * which one a figure came from so that a return and a ledger can legitimately
 * disagree and the reason is written down rather than looked for.
 */

/** Currencies a document may be raised in. INR is the base and the default. */
export const BASE_CURRENCY = 'INR' as const;

/**
 * The currencies offered, with the decimals their minor unit actually has.
 *
 * Deliberately a short list, not ISO 4217 in full. Every entry here is one an
 * Indian SMB plausibly exports in or imports from, and each has to be checked
 * for its minor unit -- JPY has none, and a yen invoice shown as
 * "JPY 1,200.00" is wrong in a way the customer notices.
 */
export const CURRENCIES: Record<
  string,
  { name: string; symbol: string; decimals: number }
> = {
  INR: { name: 'Indian Rupee', symbol: '₹', decimals: 2 },
  USD: { name: 'US Dollar', symbol: '$', decimals: 2 },
  EUR: { name: 'Euro', symbol: '€', decimals: 2 },
  GBP: { name: 'Pound Sterling', symbol: '£', decimals: 2 },
  AED: { name: 'UAE Dirham', symbol: 'د.إ', decimals: 2 },
  SGD: { name: 'Singapore Dollar', symbol: 'S$', decimals: 2 },
  AUD: { name: 'Australian Dollar', symbol: 'A$', decimals: 2 },
  CAD: { name: 'Canadian Dollar', symbol: 'C$', decimals: 2 },
  JPY: { name: 'Japanese Yen', symbol: '¥', decimals: 0 },
  CNY: { name: 'Chinese Yuan', symbol: '¥', decimals: 2 },
};

export type CurrencyCode = string;

/** Where a rate came from. See the note above: this is a legal distinction. */
export type RateSource = 'CBIC' | 'RBI' | 'BANK' | 'MANUAL';

export function isSupportedCurrency(code: unknown): boolean {
  return typeof code === 'string' && code.toUpperCase() in CURRENCIES;
}

export function normaliseCurrency(code: unknown): CurrencyCode {
  const upper = String(code ?? '').trim().toUpperCase();
  return upper === '' ? BASE_CURRENCY : upper;
}

/** How many decimals this currency's minor unit has. Unknown ones get 2. */
export function currencyDecimals(code: CurrencyCode): number {
  return CURRENCIES[normaliseCurrency(code)]?.decimals ?? 2;
}

export class InvalidExchangeRateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidExchangeRateError';
  }
}

/**
 * Checks a rate before anything is multiplied by it.
 *
 * A rate of zero would record a foreign invoice as nil in the books and leave
 * a receivable that can never be settled; a negative one is meaningless. Both
 * are refused loudly here rather than producing a plausible-looking entry.
 *
 * The upper bound is a typo guard, not an economic claim. The mistake people
 * actually make is a factor of 100 -- 8300 for 83.00 -- which would record a
 * USD 1,000 invoice as 83 lakh. The bound is therefore set just above what any
 * currency on the offered list trades at: sterling, the dearest of them, is
 * around 110 to the rupee, so 1,000 leaves nine times the headroom and still
 * catches the slip. It was 100,000 first, which let 8300 through: a guard
 * loose enough to pass the mistake it exists for is decoration.
 *
 * WHAT THIS CANNOT CATCH, stated so nobody mistakes it for a safety net: the
 * same slip in the other direction. 0.83 for 83.00 is a plausible rate for a
 * currency this does not list, and no arithmetic here can tell it from a real
 * one. Only the person entering it can.
 */
export function assertValidRate(
  rate: MoneyInput,
  currency: CurrencyCode = BASE_CURRENCY,
): Decimal {
  const value = money(rate);

  if (normaliseCurrency(currency) === BASE_CURRENCY) {
    // The base currency's rate is 1 by definition. Anything else is a caller
    // bug and would scale the whole of a rupee invoice.
    if (!value.equals(1)) {
      throw new InvalidExchangeRateError(
        `${BASE_CURRENCY} is the base currency, so its exchange rate is 1, ` +
          `not ${value.toString()}.`,
      );
    }
    return value;
  }

  if (value.lessThanOrEqualTo(0)) {
    throw new InvalidExchangeRateError(
      `An exchange rate must be greater than zero; got ${value.toString()}. ` +
        'A rate of zero would record this document as nil in the books and ' +
        'leave a balance that can never be settled.',
    );
  }

  if (value.greaterThan(1000)) {
    throw new InvalidExchangeRateError(
      `${value.toString()} is not a plausible rate per 1 ${currency}. ` +
        'Check whether a decimal point is missing — 8300 instead of 83.00 ' +
        'would record this document at a hundred times its value.',
    );
  }

  return value;
}

/**
 * A foreign amount in rupees.
 *
 * Rounded to paise, because that is what the column stores and what the
 * journal line will hold. Rounding here rather than at the end of a sum is
 * deliberate and matches `computeDocumentTotals`: a stored line must equal
 * what the total was built from.
 */
export function toBase(
  foreignAmount: MoneyInput,
  rate: MoneyInput,
  currency: CurrencyCode = BASE_CURRENCY,
): Decimal {
  if (normaliseCurrency(currency) === BASE_CURRENCY) {
    return toAmount(foreignAmount);
  }
  return toAmount(money(foreignAmount).times(assertValidRate(rate, currency)));
}

/**
 * A rupee amount expressed in the document's currency.
 *
 * Used for presentation only -- the foreign figure on a printed bill -- and
 * rounded to that currency's own minor unit, so a yen total has no decimals.
 * Never round-trip through this to get back to rupees: dividing and
 * re-multiplying does not return the original paise, and the books must hold
 * the figure that was actually posted.
 */
export function fromBase(
  baseAmount: MoneyInput,
  rate: MoneyInput,
  currency: CurrencyCode = BASE_CURRENCY,
): Decimal {
  if (normaliseCurrency(currency) === BASE_CURRENCY) {
    return toAmount(baseAmount);
  }
  const value = assertValidRate(rate, currency);
  return money(baseAmount)
    .dividedBy(value)
    .toDecimalPlaces(currencyDecimals(currency), Decimal.ROUND_HALF_UP);
}

export interface SettlementInput {
  /** The document's currency. INR means there is nothing to do. */
  currency: CurrencyCode;
  /** Amount received or paid, in the document's currency. */
  foreignAmount: MoneyInput;
  /** The rate the document was recorded at — what the receivable sits at. */
  documentRate: MoneyInput;
  /** The rate on the day of settlement — what the money was actually worth. */
  settlementRate: MoneyInput;
}

export interface SettlementResult {
  /** What comes off the receivable, at the rate it was recorded at. */
  baseSettled: Decimal;
  /** What actually hit the bank, at the settlement rate. */
  baseReceived: Decimal;
  /**
   * `baseReceived - baseSettled`. Positive is a gain on a receivable,
   * negative a loss. Zero when the rate has not moved, which is the common
   * case and must post nothing at all.
   */
  difference: Decimal;
  kind: 'GAIN' | 'LOSS' | 'NONE';
}

/**
 * The exchange difference realised when a foreign-currency document is
 * settled.
 *
 * Direction is the caller's business, not this function's. For a *receivable*
 * a positive difference is a gain: more rupees arrived than were booked. For a
 * *payable* the same positive difference is a loss: more rupees had to be paid
 * out than were booked. This returns the signed difference and the caller --
 * which knows whether it is settling a customer or a supplier -- decides which
 * head it goes to. Encoding the direction here would mean two nearly identical
 * functions and one of them eventually getting called for the wrong side.
 */
export function settlementDifference(
  input: SettlementInput,
): SettlementResult {
  const currency = normaliseCurrency(input.currency);

  if (currency === BASE_CURRENCY) {
    const amount = toAmount(input.foreignAmount);
    return {
      baseSettled: amount,
      baseReceived: amount,
      difference: ZERO,
      kind: 'NONE',
    };
  }

  const baseSettled = toBase(input.foreignAmount, input.documentRate, currency);
  const baseReceived = toBase(
    input.foreignAmount,
    input.settlementRate,
    currency,
  );
  const difference = subtract(baseReceived, baseSettled);

  return {
    baseSettled,
    baseReceived,
    difference,
    kind: isZero(difference)
      ? 'NONE'
      : compare(difference, 0) > 0
        ? 'GAIN'
        : 'LOSS',
  };
}

export interface RestatementInput {
  currency: CurrencyCode;
  /** What is still outstanding, in the document's currency. */
  foreignOutstanding: MoneyInput;
  /** The rate the balance currently sits at in the books. */
  bookedRate: MoneyInput;
  /** The rate on the balance sheet date. */
  closingRate: MoneyInput;
}

export interface RestatementResult {
  /** What the balance is carried at now. */
  carryingAmount: Decimal;
  /** What it is worth at the closing rate. */
  restatedAmount: Decimal;
  /** Signed, same convention as `settlementDifference`. */
  difference: Decimal;
  kind: 'GAIN' | 'LOSS' | 'NONE';
}

/**
 * Year-end restatement of an outstanding foreign-currency balance.
 *
 * AS 11 requires monetary items still outstanding at the balance sheet date to
 * be reported at the closing rate, with the difference taken to the P&L. The
 * gain is **unrealised** -- nobody has received anything -- which is why the
 * caller must post it as a reversible entry on the first day of the next year,
 * and why this is kept distinct from `settlementDifference` rather than being
 * the same function with a flag. The two produce the same arithmetic and mean
 * entirely different things to an auditor.
 */
export function restatementDifference(
  input: RestatementInput,
): RestatementResult {
  const currency = normaliseCurrency(input.currency);

  if (currency === BASE_CURRENCY) {
    const amount = toAmount(input.foreignOutstanding);
    return {
      carryingAmount: amount,
      restatedAmount: amount,
      difference: ZERO,
      kind: 'NONE',
    };
  }

  const carryingAmount = toBase(
    input.foreignOutstanding,
    input.bookedRate,
    currency,
  );
  const restatedAmount = toBase(
    input.foreignOutstanding,
    input.closingRate,
    currency,
  );
  const difference = subtract(restatedAmount, carryingAmount);

  return {
    carryingAmount,
    restatedAmount,
    difference,
    kind: isZero(difference)
      ? 'NONE'
      : compare(difference, 0) > 0
        ? 'GAIN'
        : 'LOSS',
  };
}

/**
 * Formats an amount in its own currency, for a printed document.
 *
 * `en-IN` grouping is applied to rupees only. A dollar total shown as
 * "$1,23,456.00" is the single most obvious way to tell an export customer
 * that their invoice was produced by software that did not expect them.
 */
export function formatForeign(
  amount: MoneyInput,
  currency: CurrencyCode,
): string {
  const code = normaliseCurrency(currency);
  const decimals = currencyDecimals(code);
  const symbol = CURRENCIES[code]?.symbol ?? '';
  const value = money(amount).toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP);

  const formatted = new Intl.NumberFormat(
    code === BASE_CURRENCY ? 'en-IN' : 'en-US',
    { minimumFractionDigits: decimals, maximumFractionDigits: decimals },
  ).format(Number(value));

  return symbol ? `${symbol}${formatted}` : `${formatted} ${code}`;
}
