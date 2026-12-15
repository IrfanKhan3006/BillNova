import { BadRequestException, Injectable } from '@nestjs/common';
import {
  BASE_CURRENCY,
  CURRENCIES,
  type CurrencyCode,
  type RateSource,
  InvalidExchangeRateError,
  assertValidRate,
  isSupportedCurrency,
  normaliseCurrency,
  settlementDifference,
  toBase,
} from '@billnova/billing-engine';

/**
 * Foreign currency, resolved in one place (roadmap Phase 4).
 *
 * Every write path that accepts a currency comes through here, for the same
 * reason every cost centre comes through `CostCentresService.resolveCode`: the
 * currency and the rate are two fields that have to agree, and a path that
 * validates them itself is a path that eventually does not.
 *
 * The arithmetic is all in `@billnova/billing-engine/forex` and is pure and
 * tested there. What this adds is the part that needs the request and the
 * database: turning whatever the caller sent into a currency, a rate and a
 * source, refusing the combinations that cannot be meant, and computing a
 * settlement's exchange difference against the document it settles.
 */
@Injectable()
export class CurrencyService {
  /** For the picker. Code, name, symbol and decimals, the base first. */
  list() {
    return Object.entries(CURRENCIES)
      .map(([code, meta]) => ({ code, ...meta, isBase: code === BASE_CURRENCY }))
      .sort((a, b) =>
        a.isBase === b.isBase ? a.code.localeCompare(b.code) : a.isBase ? -1 : 1,
      );
  }

  /**
   * What a document will be stored with.
   *
   * Returns the base currency and a rate of 1 for everything that does not
   * name a currency, which is every existing caller and every domestic
   * document. A caller that names INR but also a rate is refused rather than
   * having the rate quietly ignored: it means the caller believes something
   * about this document that is not true.
   */
  resolveDocument(input: {
    currency?: string | null;
    exchangeRate?: number | string | null;
    rateSource?: string | null;
  }): { currency: CurrencyCode; exchangeRate: string; rateSource: RateSource | null } {
    const currency = normaliseCurrency(input?.currency);

    if (currency === BASE_CURRENCY) {
      if (
        input?.exchangeRate !== undefined &&
        input?.exchangeRate !== null &&
        Number(input.exchangeRate) !== 1
      ) {
        throw new BadRequestException(
          `A rupee document has no exchange rate — ${BASE_CURRENCY} is the ` +
            'currency the books are kept in. Pick a foreign currency, or ' +
            'leave the rate out.',
        );
      }
      return { currency, exchangeRate: '1', rateSource: null };
    }

    if (!isSupportedCurrency(currency)) {
      throw new BadRequestException(
        `${currency} is not a currency this handles. ` +
          `Supported: ${Object.keys(CURRENCIES).join(', ')}.`,
      );
    }

    if (input?.exchangeRate === undefined || input?.exchangeRate === null) {
      throw new BadRequestException(
        `A ${currency} document needs the exchange rate on its date — the ` +
          'books are in rupees, so there is no figure to record without it. ' +
          'No rate is fetched for you on purpose: a rate nobody chose is a ' +
          'rate nobody can defend to an auditor.',
      );
    }

    return {
      currency,
      exchangeRate: this.rate(input.exchangeRate, currency).toString(),
      rateSource: this.source(input?.rateSource),
    };
  }

  /**
   * The exchange difference realised by settling `foreignAmount` of a document
   * that was booked at `documentRate`.
   *
   * Returns the figures the posting document needs, with the gain and the loss
   * as two non-negative fields — see the note on `PostingDocument.exchangeGain`
   * for why that is not one signed field.
   *
   * `direction` decides which head the difference goes to, and it is the only
   * thing here that knows: the same positive difference is a gain when a
   * customer pays us and a loss when we pay a supplier.
   */
  settle(input: {
    currency?: string | null;
    foreignAmount?: number | string | null;
    /**
     * The rate the document was booked at. Typed loosely because it arrives
     * straight off a Prisma row, where a Decimal(18,6) column is a `Decimal`
     * and not a number -- and `Number()`-ing it on the way in is exactly how
     * precision gets lost at the edge of an otherwise exact pipeline.
     */
    documentRate?: unknown;
    settlementRate?: unknown;
    direction: 'RECEIVABLE' | 'PAYABLE';
  }): {
    currency: CurrencyCode;
    settlementRate: string;
    foreignAmount: string | null;
    /** Rupees off the party's balance, at the rate the document was booked at. */
    baseSettled: string;
    /** Rupees that actually moved. */
    baseMoved: string;
    exchangeGain: string;
    exchangeLoss: string;
    /** Signed, for storing on the row. */
    exchangeDiff: string;
  } {
    const currency = normaliseCurrency(input?.currency);

    if (currency === BASE_CURRENCY) {
      return {
        currency,
        settlementRate: '1',
        foreignAmount: null,
        baseSettled: '0',
        baseMoved: '0',
        exchangeGain: '0',
        exchangeLoss: '0',
        exchangeDiff: '0',
      };
    }

    const documentRate = this.rate(input?.documentRate, currency);
    const settlementRate = this.rate(
      input?.settlementRate ?? input?.documentRate,
      currency,
    );

    const result = settlementDifference({
      currency,
      foreignAmount: input?.foreignAmount ?? 0,
      documentRate,
      settlementRate,
    });

    // A gain on a receivable is a gain; the same arithmetic on a payable is a
    // loss, because more rupees had to go out than were booked. This is the
    // one line in the whole feature where the direction matters.
    const isGain =
      input.direction === 'RECEIVABLE'
        ? result.kind === 'GAIN'
        : result.kind === 'LOSS';

    const magnitude = result.difference.abs();

    return {
      currency,
      settlementRate: settlementRate.toString(),
      foreignAmount: String(input?.foreignAmount ?? 0),
      baseSettled: result.baseSettled.toString(),
      baseMoved: result.baseReceived.toString(),
      exchangeGain: result.kind === 'NONE' || !isGain ? '0' : magnitude.toString(),
      exchangeLoss: result.kind === 'NONE' || isGain ? '0' : magnitude.toString(),
      exchangeDiff: (isGain ? magnitude : magnitude.negated()).toString(),
    };
  }

  /** A foreign amount in rupees, for a caller that has already resolved. */
  toBase(
    foreignAmount: number | string,
    rate: number | string,
    currency: CurrencyCode,
  ) {
    return toBase(foreignAmount, rate, currency);
  }

  /**
   * Validates a rate, turning the engine's error into a 400.
   *
   * The engine throws `InvalidExchangeRateError` because it must not depend on
   * Nest; the API has to turn that into something a client can read, or a
   * missing decimal point arrives as a 500 and reads as our bug rather than a
   * typo in the form.
   */
  private rate(value: unknown, currency: CurrencyCode) {
    try {
      return assertValidRate(value as never, currency);
    } catch (e) {
      if (e instanceof InvalidExchangeRateError) {
        throw new BadRequestException(e.message);
      }
      throw e;
    }
  }

  private source(value: unknown): RateSource | null {
    const upper = String(value ?? '').trim().toUpperCase();
    if (upper === '') return 'MANUAL';
    if (['CBIC', 'RBI', 'BANK', 'MANUAL'].includes(upper)) {
      return upper as RateSource;
    }
    throw new BadRequestException(
      `${upper} is not a rate source. Use CBIC (the Rule 34 notified rate, ` +
        'which a GST return must convert at), RBI, BANK or MANUAL.',
    );
  }
}
