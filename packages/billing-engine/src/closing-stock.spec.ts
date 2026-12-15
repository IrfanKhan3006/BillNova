import {
  DEFAULT_LEDGERS,
  balanceOf,
  balanceSheet,
  postDocument,
  profitAndLoss,
  trialBalance,
} from './index';
import type { PostingDocument } from './index';
import { toFixedString } from './money';

/**
 * Closing stock — roadmap R9.
 *
 * THE DEFECT THIS EXISTS TO PROVE FIXED. A trader buys 6,40,000 of goods,
 * sells 8,00,000 worth, and still holds 1,32,440 at cost on the last day. With
 * purchases expensed on receipt and no closing stock, the P&L charges the
 * whole 6,40,000 to the period and reports a gross profit of 1,60,000 against
 * a true 2,92,440 — and on a tenant that buys in bulk near year end it
 * reports an outright loss the business did not make. Everything ties, and a
 * practising CA rejects it on sight, because goods bought and not sold are an
 * asset.
 *
 * The figures below are the Phase 1 rehearsal's shape with the dev tenant's
 * real valuation, and they are asserted to the paise.
 */

const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

const PURCHASES = 640000;
const SALES = 800000;
const CLOSING = 132440;

const doc = (over: Partial<PostingDocument>): PostingDocument => ({
  sourceType: 'SALES_INVOICE',
  sourceId: 's',
  number: 'X',
  date: d('2027-03-31'),
  ...over,
}) as PostingDocument;

/** The year's trading, with no closing stock posted. */
const TRADING: PostingDocument[] = [
  doc({
    sourceType: 'PURCHASE_INVOICE',
    sourceId: 'pur-1',
    number: 'PUR-00001',
    date: d('2026-06-10'),
    taxableValue: PURCHASES,
    total: PURCHASES,
    partyId: 'vendor-1',
  }),
  doc({
    sourceType: 'SALES_INVOICE',
    sourceId: 'inv-1',
    number: 'INV-00001',
    date: d('2026-09-14'),
    taxableValue: SALES,
    total: SALES,
    partyId: 'customer-1',
  }),
];

const CLOSING_DOC = doc({
  sourceType: 'CLOSING_STOCK',
  sourceId: 'close-2027-03',
  number: 'CS-00001',
  date: d('2027-03-31'),
  total: CLOSING,
  narration: 'Closing stock as at 31 March 2027, at cost (FIFO)',
});

const OPENING_DOC = doc({
  sourceType: 'OPENING_STOCK',
  sourceId: 'close-2027-03',
  number: 'OS-00001',
  date: d('2027-04-01'),
  total: CLOSING,
  narration: 'Opening stock brought forward',
});

const entriesOf = (docs: PostingDocument[]) => docs.map((x) => postDocument(x));

describe('the phantom loss R9 records', () => {
  it('overstates expenses when no closing stock is posted', () => {
    const pl = profitAndLoss(entriesOf(TRADING), DEFAULT_LEDGERS);
    expect(toFixedString(pl.totalExpenses)).toBe('640000.00');
    expect(toFixedString(pl.netProfit)).toBe('160000.00');
  });

  it('shows no stock on the Balance Sheet at all', () => {
    expect(
      toFixedString(balanceOf(entriesOf(TRADING), 'STOCK_IN_HAND')),
    ).toBe('0.00');
  });
});

describe('closing stock, posted', () => {
  const entries = entriesOf([...TRADING, CLOSING_DOC]);

  it('is two lines and balances', () => {
    const entry = postDocument(CLOSING_DOC);
    expect(entry.lines).toHaveLength(2);
    expect(entry.voucher.type).toBe('JOURNAL');
    const stock = entry.lines.find((l) => l.ledger === 'STOCK_IN_HAND')!;
    const closing = entry.lines.find((l) => l.ledger === 'CLOSING_STOCK')!;
    expect(toFixedString(stock.debit)).toBe('132440.00');
    expect(toFixedString(closing.credit)).toBe('132440.00');
  });

  it('brings the profit to what the business actually made', () => {
    const pl = profitAndLoss(entries, DEFAULT_LEDGERS);
    // 8,00,000 sales + 1,32,440 closing stock, less 6,40,000 purchases.
    expect(toFixedString(pl.netProfit)).toBe('292440.00');
  });

  it('leaves the Purchase Account showing the year gross', () => {
    // The figure a CA asks for. Crediting PURCHASES directly would give the
    // same profit and destroy this.
    expect(toFixedString(balanceOf(entries, 'PURCHASES'))).toBe('640000.00');
  });

  it('puts the stock on the Balance Sheet, which still balances', () => {
    const bs = balanceSheet(entries, DEFAULT_LEDGERS);
    expect(toFixedString(balanceOf(entries, 'STOCK_IN_HAND'))).toBe('132440.00');
    expect(bs.balances).toBe(true);
    expect(toFixedString(bs.difference)).toBe('0.00');
  });

  it('appears in the Trial Balance, which still ties', () => {
    const tb = trialBalance(entries, DEFAULT_LEDGERS);
    expect(tb.ties).toBe(true);
    const row = tb.rows.find((r) => r.ledger === 'STOCK_IN_HAND')!;
    expect(toFixedString(row.debit)).toBe('132440.00');
  });

  it('is picked up by every statement with no statement code aware of it', () => {
    // The point of making it an entry rather than a row the P&L fetches: a
    // fetched row would read right while the Balance Sheet showed no stock
    // and the Trial Balance did not contain the figure, so the two statements
    // would disagree about the same business.
    const pl = profitAndLoss(entries, DEFAULT_LEDGERS);
    expect(pl.income.some((l) => l.ledger === 'CLOSING_STOCK')).toBe(true);
    expect(
      balanceSheet(entries, DEFAULT_LEDGERS).assets.some(
        (l) => l.ledger === 'STOCK_IN_HAND',
      ),
    ).toBe(true);
  });
});

describe('opening stock, next period', () => {
  it('charges last period stock to the period that sells it', () => {
    const entry = postDocument(OPENING_DOC);
    const opening = entry.lines.find((l) => l.ledger === 'OPENING_STOCK')!;
    const stock = entry.lines.find((l) => l.ledger === 'STOCK_IN_HAND')!;
    expect(toFixedString(opening.debit)).toBe('132440.00');
    expect(toFixedString(stock.credit)).toBe('132440.00');
  });

  it('leaves no stock asset standing once reversed', () => {
    const entries = entriesOf([...TRADING, CLOSING_DOC, OPENING_DOC]);
    expect(toFixedString(balanceOf(entries, 'STOCK_IN_HAND'))).toBe('0.00');
  });

  it('nets to nothing across the two periods taken together', () => {
    // Over any span containing both entries the pair cancels, which is what
    // makes it a period allocation rather than a figure invented twice.
    const entries = entriesOf([CLOSING_DOC, OPENING_DOC]);
    const pl = profitAndLoss(entries, DEFAULT_LEDGERS);
    expect(toFixedString(pl.netProfit)).toBe('0.00');
    expect(balanceSheet(entries, DEFAULT_LEDGERS).balances).toBe(true);
  });
});

describe('the engine refuses a closing stock entry with no figure', () => {
  it('requires a total', () => {
    expect(() =>
      postDocument(doc({ sourceType: 'CLOSING_STOCK', sourceId: 'x', total: undefined })),
    ).toThrow();
  });

  it('refuses a zero figure rather than posting an empty voucher', () => {
    expect(() =>
      postDocument(doc({ sourceType: 'CLOSING_STOCK', sourceId: 'x', total: 0 })),
    ).toThrow();
  });
});
