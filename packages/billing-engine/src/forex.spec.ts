import {
  BASE_CURRENCY,
  CURRENCIES,
  InvalidExchangeRateError,
  assertValidRate,
  currencyDecimals,
  formatForeign,
  fromBase,
  isSupportedCurrency,
  normaliseCurrency,
  restatementDifference,
  settlementDifference,
  toBase,
} from './forex';
import { ZERO, toFixedString } from './money';

const s = (d: unknown) => toFixedString(d as never);

describe('currency list', () => {
  it('offers INR as the base', () => {
    expect(BASE_CURRENCY).toBe('INR');
    expect(CURRENCIES.INR.decimals).toBe(2);
  });

  it('knows the yen has no minor unit', () => {
    // A JPY invoice printed as "¥1,200.00" is wrong in a way the customer
    // notices, which is why the decimals are per-currency and not a constant.
    expect(currencyDecimals('JPY')).toBe(0);
    expect(currencyDecimals('USD')).toBe(2);
  });

  it('treats an unknown currency as two decimals rather than throwing', () => {
    expect(currencyDecimals('ZZZ')).toBe(2);
  });

  it('recognises only what it offers', () => {
    expect(isSupportedCurrency('usd')).toBe(true);
    expect(isSupportedCurrency('ZZZ')).toBe(false);
    expect(isSupportedCurrency(null)).toBe(false);
  });

  it('reads a blank currency as the base, not as an error', () => {
    expect(normaliseCurrency('')).toBe('INR');
    expect(normaliseCurrency(undefined)).toBe('INR');
    expect(normaliseCurrency(' usd ')).toBe('USD');
  });
});

describe('assertValidRate', () => {
  it('requires the base currency to be exactly 1', () => {
    expect(s(assertValidRate(1, 'INR'))).toBe('1.00');
    expect(() => assertValidRate(83, 'INR')).toThrow(InvalidExchangeRateError);
  });

  it('refuses a zero rate, which would book the document as nil', () => {
    expect(() => assertValidRate(0, 'USD')).toThrow(/greater than zero/);
  });

  it('refuses a negative rate', () => {
    expect(() => assertValidRate(-83, 'USD')).toThrow(InvalidExchangeRateError);
  });

  it('catches the missing decimal point', () => {
    // 8300 instead of 83.00 is the mistake people actually make, and the
    // first version of this guard -- bounded at 100,000 -- let it straight
    // through. Dev proved it: the bill was accepted at 8300.
    expect(() => assertValidRate(8300, 'USD')).toThrow(/decimal point/);
    expect(() => assertValidRate(8300000, 'USD')).toThrow(/decimal point/);
  });

  it('still accepts the dearest currency it offers', () => {
    // Sterling sits near 110. The bound has to clear that comfortably or the
    // guard refuses real invoices, which is a worse failure than letting a
    // typo through.
    expect(s(assertValidRate('110.50', 'GBP'))).toBe('110.50');
    expect(s(assertValidRate('999.99', 'USD'))).toBe('999.99');
  });

  it('accepts a real rate', () => {
    expect(s(assertValidRate('83.4567', 'USD'))).toBe('83.46');
  });
});

describe('toBase', () => {
  it('converts at the given rate, rounded to paise', () => {
    expect(s(toBase(1000, '83.25', 'USD'))).toBe('83250.00');
  });

  it('is a no-op for rupees, whatever the rate argument', () => {
    expect(s(toBase('1234.56', 1, 'INR'))).toBe('1234.56');
  });

  it('rounds half up at the paise, like every other amount', () => {
    // 100 * 83.455 = 8345.50 exactly; 10.005 * 83 = 830.415 -> 830.42
    expect(s(toBase('10.005', 83, 'USD'))).toBe('830.42');
  });

  it('refuses to convert at an impossible rate', () => {
    expect(() => toBase(1000, 0, 'USD')).toThrow(InvalidExchangeRateError);
  });
});

describe('fromBase', () => {
  it('expresses rupees in the document currency', () => {
    expect(s(fromBase('83250.00', '83.25', 'USD'))).toBe('1000.00');
  });

  it('rounds a yen figure to whole yen', () => {
    expect(fromBase('100000', '0.55', 'JPY').toString()).toBe('181818');
  });

  it('does not round-trip to the paise, which is why the books keep the base', () => {
    // The point of the test: 1/3 of a rupee cannot survive the trip, so a
    // posting must never be derived by converting back.
    const foreign = fromBase('1000.00', '3', 'USD'); // 333.33
    expect(s(toBase(foreign, '3', 'USD'))).toBe('999.99');
  });
});

describe('settlementDifference — the realised exchange gain', () => {
  const invoice = {
    currency: 'USD',
    foreignAmount: 1000,
    documentRate: '83.00',
  };

  it('reports a gain when the rupee has weakened', () => {
    const r = settlementDifference({ ...invoice, settlementRate: '84.50' });
    expect(s(r.baseSettled)).toBe('83000.00');
    expect(s(r.baseReceived)).toBe('84500.00');
    expect(s(r.difference)).toBe('1500.00');
    expect(r.kind).toBe('GAIN');
  });

  it('reports a loss when the rupee has strengthened', () => {
    const r = settlementDifference({ ...invoice, settlementRate: '81.75' });
    expect(s(r.difference)).toBe('-1250.00');
    expect(r.kind).toBe('LOSS');
  });

  it('posts nothing when the rate has not moved', () => {
    const r = settlementDifference({ ...invoice, settlementRate: '83.00' });
    expect(s(r.difference)).toBe('0.00');
    expect(r.kind).toBe('NONE');
  });

  it('is inert for a rupee document', () => {
    const r = settlementDifference({
      currency: 'INR',
      foreignAmount: 5000,
      documentRate: 1,
      settlementRate: 1,
    });
    expect(s(r.baseSettled)).toBe('5000.00');
    expect(s(r.difference)).toBe('0.00');
    expect(r.kind).toBe('NONE');
  });

  it('settles a part payment on the part, not the whole invoice', () => {
    // 400 of the 1,000 received at 84.50: the gain is on 400, not on 1,000.
    const r = settlementDifference({
      ...invoice,
      foreignAmount: 400,
      settlementRate: '84.50',
    });
    expect(s(r.baseSettled)).toBe('33200.00');
    expect(s(r.difference)).toBe('600.00');
  });

  it('keeps the signed difference and leaves the side to the caller', () => {
    // Documented behaviour: the same positive difference is a gain on a
    // receivable and a loss on a payable. This function does not know which.
    const r = settlementDifference({ ...invoice, settlementRate: '84.50' });
    expect(r.kind).toBe('GAIN');
    expect(r.difference.isPositive()).toBe(true);
  });

  it('the parts of a settlement add up to the whole', () => {
    const whole = settlementDifference({ ...invoice, settlementRate: '84.50' });
    const a = settlementDifference({
      ...invoice,
      foreignAmount: 600,
      settlementRate: '84.50',
    });
    const b = settlementDifference({
      ...invoice,
      foreignAmount: 400,
      settlementRate: '84.50',
    });
    expect(s(a.difference.plus(b.difference))).toBe(s(whole.difference));
    expect(s(a.baseSettled.plus(b.baseSettled))).toBe(s(whole.baseSettled));
  });
});

describe('restatementDifference — the unrealised year-end difference', () => {
  it('restates an outstanding balance at the closing rate', () => {
    const r = restatementDifference({
      currency: 'USD',
      foreignOutstanding: 2000,
      bookedRate: '83.00',
      closingRate: '85.20',
    });
    expect(s(r.carryingAmount)).toBe('166000.00');
    expect(s(r.restatedAmount)).toBe('170400.00');
    expect(s(r.difference)).toBe('4400.00');
    expect(r.kind).toBe('GAIN');
  });

  it('is inert for a rupee balance', () => {
    const r = restatementDifference({
      currency: 'INR',
      foreignOutstanding: 9000,
      bookedRate: 1,
      closingRate: 1,
    });
    expect(r.kind).toBe('NONE');
    expect(s(r.difference)).toBe('0.00');
  });

  it('reports nothing when the closing rate equals the booked rate', () => {
    const r = restatementDifference({
      currency: 'EUR',
      foreignOutstanding: 500,
      bookedRate: '90.00',
      closingRate: '90.00',
    });
    expect(r.kind).toBe('NONE');
  });

  it('agrees arithmetically with a settlement at the same two rates', () => {
    // Same numbers, different meaning. The test exists to pin the fact that
    // the arithmetic is identical and the distinction is realised vs not --
    // which is exactly why they are two functions.
    const common = { currency: 'USD', bookedRate: '83.00', closingRate: '84.50' };
    const restated = restatementDifference({
      ...common,
      foreignOutstanding: 1000,
    });
    const settled = settlementDifference({
      currency: 'USD',
      foreignAmount: 1000,
      documentRate: '83.00',
      settlementRate: '84.50',
    });
    expect(s(restated.difference)).toBe(s(settled.difference));
  });
});

describe('formatForeign', () => {
  it('groups rupees the Indian way', () => {
    expect(formatForeign('123456.00', 'INR')).toBe('₹1,23,456.00');
  });

  it('does NOT group a dollar amount the Indian way', () => {
    // The giveaway that software did not expect an export customer.
    expect(formatForeign('123456.00', 'USD')).toBe('$123,456.00');
  });

  it('prints yen without decimals', () => {
    expect(formatForeign('1200', 'JPY')).toBe('¥1,200');
  });

  it('falls back to the code when there is no symbol', () => {
    expect(formatForeign('100', 'ZZZ')).toBe('100.00 ZZZ');
  });
});

/* ─── The posted entry, which is the point of all of the above ────────── */

import { postDocument } from './posting';
import type { PostingDocument } from './posting';

describe('the journal entry a foreign-currency receipt produces', () => {
  const receipt = (extra: Partial<PostingDocument>): PostingDocument => ({
    sourceType: 'PAYMENT_RECEIVED',
    sourceId: 'pay-1',
    number: 'RV-0001',
    date: new Date('2026-12-15T00:00:00Z'),
    partyId: 'cust-1',
    instrument: 'bank',
    narration: 'Receipt',
    ...extra,
  });

  const lineFor = (entry: ReturnType<typeof postDocument>, code: string) =>
    entry.lines.find((l) => l.ledger === code);

  it('credits the customer at the invoice rate and the gain separately', () => {
    // USD 1,000 invoiced at 83.00, received at 84.50.
    const entry = postDocument(
      receipt({ settled: '83000.00', exchangeGain: '1500.00' }),
    );

    expect(s(lineFor(entry, 'BANK')!.debit)).toBe('84500.00');
    expect(s(lineFor(entry, 'DEBTORS')!.credit)).toBe('83000.00');
    expect(s(lineFor(entry, 'EXCHANGE_GAIN')!.credit)).toBe('1500.00');
    expect(lineFor(entry, 'EXCHANGE_LOSS')).toBeUndefined();
  });

  it('balances', () => {
    const entry = postDocument(
      receipt({ settled: '83000.00', exchangeGain: '1500.00' }),
    );
    const debits = entry.lines.reduce((a, l) => a.plus(l.debit), ZERO);
    const credits = entry.lines.reduce((a, l) => a.plus(l.credit), ZERO);
    expect(s(debits)).toBe(s(credits));
    expect(s(debits)).toBe('84500.00');
  });

  it('puts a loss in the loss account, on the debit side', () => {
    // The failure this guards: one signed field would have debited
    // EXCHANGE_GAIN, giving a gain account with a debit balance.
    const entry = postDocument(
      receipt({ settled: '83000.00', exchangeLoss: '1250.00' }),
    );

    expect(s(lineFor(entry, 'BANK')!.debit)).toBe('81750.00');
    expect(s(lineFor(entry, 'DEBTORS')!.credit)).toBe('83000.00');
    expect(s(lineFor(entry, 'EXCHANGE_LOSS')!.debit)).toBe('1250.00');
    expect(lineFor(entry, 'EXCHANGE_GAIN')).toBeUndefined();
  });

  it('is exactly the old two-line entry for a rupee receipt', () => {
    // The regression that matters: every receipt today is this one.
    const entry = postDocument(receipt({ settled: '5000.00' }));
    expect(entry.lines).toHaveLength(2);
    expect(s(lineFor(entry, 'BANK')!.debit)).toBe('5000.00');
    expect(s(lineFor(entry, 'DEBTORS')!.credit)).toBe('5000.00');
  });

  it('puts a gain on a payable through the gain account', () => {
    // The rupee strengthened, so settling the supplier cost less.
    const entry = postDocument({
      sourceType: 'PAYMENT_MADE',
      sourceId: 'pay-3',
      number: 'PV-0002',
      date: new Date('2026-12-15T00:00:00Z'),
      partyId: 'vend-1',
      instrument: 'bank',
      settled: '83000.00',
      exchangeGain: '1250.00',
      narration: 'Payment',
    });

    expect(s(lineFor(entry, 'CREDITORS')!.debit)).toBe('83000.00');
    expect(s(lineFor(entry, 'BANK')!.credit)).toBe('81750.00');
    expect(s(lineFor(entry, 'EXCHANGE_GAIN')!.credit)).toBe('1250.00');
  });

  it('is exactly the old two-line entry for a rupee payment', () => {
    const entry = postDocument({
      sourceType: 'PAYMENT_MADE',
      sourceId: 'pay-4',
      number: 'PV-0003',
      date: new Date('2026-12-15T00:00:00Z'),
      partyId: 'vend-1',
      instrument: 'cash',
      settled: '2000.00',
      narration: 'Payment',
    });
    expect(entry.lines).toHaveLength(2);
    expect(s(lineFor(entry, 'CASH')!.credit)).toBe('2000.00');
  });

  it('mirrors for a payment to a supplier', () => {
    const entry = postDocument({
      sourceType: 'PAYMENT_MADE',
      sourceId: 'pay-2',
      number: 'PV-0001',
      date: new Date('2026-12-15T00:00:00Z'),
      partyId: 'vend-1',
      instrument: 'bank',
      settled: '83000.00',
      // More rupees had to go out than were booked: a loss on a payable.
      exchangeLoss: '1500.00',
      narration: 'Payment',
    });

    // 84,500 leaves the bank, not 81,500: a payable booked at 83,000 that
    // costs more to settle is a loss, and the extra rupees really do go out.
    // This expectation was wrong the first time it was written, and the
    // engine's balance check is what said so.
    expect(s(lineFor(entry, 'CREDITORS')!.debit)).toBe('83000.00');
    expect(s(lineFor(entry, 'BANK')!.credit)).toBe('84500.00');
    expect(s(lineFor(entry, 'EXCHANGE_LOSS')!.debit)).toBe('1500.00');
  });

  it('carries the difference straight from settlementDifference', () => {
    // End to end: the engine's own figure, posted, with nothing in between.
    const diff = settlementDifference({
      currency: 'USD',
      foreignAmount: 1000,
      documentRate: '83.00',
      settlementRate: '84.50',
    });

    const entry = postDocument(
      receipt({
        settled: diff.baseSettled,
        ...(diff.kind === 'GAIN'
          ? { exchangeGain: diff.difference }
          : { exchangeLoss: diff.difference.abs() }),
      }),
    );

    expect(s(lineFor(entry, 'BANK')!.debit)).toBe(s(diff.baseReceived));
  });
});
