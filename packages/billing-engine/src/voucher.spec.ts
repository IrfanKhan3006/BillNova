import {
  InvalidVoucherError,
  MANUAL_VOUCHER_TYPES,
  buildManualEntry,
  buildOpeningBalanceEntry,
  entriesBalance,
  isManualVoucherType,
  reverseEntry,
} from './voucher';
import { DEFAULT_LEDGERS } from './chart-of-accounts';
import { postDocument } from './posting';
import { toAmount, toFixedString } from './money';
import { balanceSheet, trialBalance } from './statements';

const DATE = new Date('2026-04-15T00:00:00.000Z');

const manual = (lines: any[], type: any = 'JOURNAL') =>
  buildManualEntry(
    { type, number: 'JV-00001', date: DATE, lines },
    'voucher-1',
  );

describe('manual vouchers', () => {
  it('accepts a balanced two-line journal', () => {
    const e = manual([
      { ledgerCode: 'ROUND_OFF', side: 'DEBIT', amount: '100.00' },
      { ledgerCode: 'CASH', side: 'CREDIT', amount: '100.00' },
    ]);

    expect(toFixedString(e.totalDebit)).toBe('100.00');
    expect(toFixedString(e.totalCredit)).toBe('100.00');
    expect(e.sourceType).toBe('MANUAL');
    expect(e.voucher.type).toBe('JOURNAL');
  });

  it('accepts a contra between cash and bank', () => {
    const e = manual(
      [
        { ledgerCode: 'BANK', side: 'DEBIT', amount: '5000' },
        { ledgerCode: 'CASH', side: 'CREDIT', amount: '5000' },
      ],
      'CONTRA',
    );
    expect(e.voucher.type).toBe('CONTRA');
  });

  it('accepts one debit against several credits', () => {
    const e = manual([
      { ledgerCode: 'CASH', side: 'DEBIT', amount: '300.00' },
      { ledgerCode: 'DEBTORS', side: 'CREDIT', amount: '100.00', partyId: 'c1' },
      { ledgerCode: 'DEBTORS', side: 'CREDIT', amount: '200.00', partyId: 'c2' },
    ]);
    expect(e.lines).toHaveLength(3);
    // The same ledger twice is an ordinary voucher, not an error: a receipt
    // settling two customers' bills looks exactly like this.
    expect(e.lines.filter((l) => l.ledger === 'DEBTORS')).toHaveLength(2);
    expect(e.lines[1].partyId).toBe('c1');
  });

  it('refuses an entry that does not balance, and says by how much', () => {
    expect(() =>
      manual([
        { ledgerCode: 'CASH', side: 'DEBIT', amount: '100.00' },
        { ledgerCode: 'SALES', side: 'CREDIT', amount: '99.99' },
      ]),
    ).toThrow(/does not balance.*difference of 0\.01/s);
  });

  it('refuses a one-sided entry', () => {
    expect(() =>
      manual([
        { ledgerCode: 'CASH', side: 'DEBIT', amount: '50' },
        { ledgerCode: 'BANK', side: 'DEBIT', amount: '50' },
      ]),
    ).toThrow(/at least one debit and at least one credit/);
  });

  it('refuses fewer than two lines', () => {
    expect(() =>
      manual([{ ledgerCode: 'CASH', side: 'DEBIT', amount: '50' }]),
    ).toThrow(/at least two lines/);
  });

  it('refuses a zero amount rather than writing an invisible line', () => {
    expect(() =>
      manual([
        { ledgerCode: 'CASH', side: 'DEBIT', amount: '0' },
        { ledgerCode: 'SALES', side: 'CREDIT', amount: '0' },
      ]),
    ).toThrow(/Line 1 \(CASH\) has no amount/);
  });

  it('refuses a negative amount instead of flipping it silently', () => {
    // A negative debit and a positive credit would tie arithmetically, which
    // is exactly why this has to be refused rather than normalised: it makes
    // one entry representable two ways and the Trial Balance columns useless.
    expect(() =>
      manual([
        { ledgerCode: 'CASH', side: 'DEBIT', amount: '-100' },
        { ledgerCode: 'SALES', side: 'CREDIT', amount: '-100' },
      ]),
    ).toThrow(/negative amount.*other side/s);
  });

  it('refuses a line with no ledger', () => {
    expect(() =>
      manual([
        { ledgerCode: '  ', side: 'DEBIT', amount: '10' },
        { ledgerCode: 'CASH', side: 'CREDIT', amount: '10' },
      ]),
    ).toThrow(/has no ledger/);
  });

  it('refuses a voucher type that must come from a document', () => {
    for (const type of ['SALES', 'PURCHASE', 'CREDIT_NOTE', 'DEBIT_NOTE']) {
      expect(() =>
        manual(
          [
            { ledgerCode: 'CASH', side: 'DEBIT', amount: '1' },
            { ledgerCode: 'SALES', side: 'CREDIT', amount: '1' },
          ],
          type,
        ),
      ).toThrow(/not a voucher type that may be raised by hand/);
    }
  });

  it('lists exactly the four hand-raisable types', () => {
    expect([...MANUAL_VOUCHER_TYPES]).toEqual([
      'JOURNAL',
      'CONTRA',
      'RECEIPT',
      'PAYMENT',
    ]);
    expect(isManualVoucherType('JOURNAL')).toBe(true);
    expect(isManualVoucherType('SALES')).toBe(false);
  });

  it('rounds a sub-paise amount at construction, so the stored entry ties', () => {
    const e = manual([
      { ledgerCode: 'CASH', side: 'DEBIT', amount: '100.005' },
      { ledgerCode: 'SALES', side: 'CREDIT', amount: '100.005' },
    ]);
    expect(toFixedString(e.lines[0].debit)).toBe('100.01');
    expect(toFixedString(e.totalDebit)).toBe('100.01');
  });
});

describe('opening balances', () => {
  const natureOf = (code: string) =>
    DEFAULT_LEDGERS.find((l) => l.code === code)!.nature;

  const opening = (balances: any[], suspense?: string) =>
    buildOpeningBalanceEntry(
      balances.map((b) => ({ ...b, nature: natureOf(b.ledgerCode) })),
      {
        number: 'OB-00001',
        date: DATE,
        sourceId: 'tenant-1',
        suspenseLedgerCode: suspense,
      },
    );

  it('puts each balance on its natural side', () => {
    const e = opening([
      { ledgerCode: 'CASH', amount: '10000' },
      { ledgerCode: 'CREDITORS', amount: '10000' },
    ]);
    const cash = e.lines.find((l) => l.ledger === 'CASH')!;
    const cred = e.lines.find((l) => l.ledger === 'CREDITORS')!;
    expect(toFixedString(cash.debit)).toBe('10000.00'); // asset -> debit
    expect(toFixedString(cred.credit)).toBe('10000.00'); // liability -> credit
    expect(e.totalDebit.equals(e.totalCredit)).toBe(true);
  });

  it('books an unmatched difference to a named suspense ledger, not a plug', () => {
    // A tenant types their bank and their debtors and stops. The difference is
    // their capital, and it must be visible and correctable.
    const e = opening([
      { ledgerCode: 'BANK', amount: '50000' },
      { ledgerCode: 'DEBTORS', amount: '20000' },
    ]);

    const suspense = e.lines.find((l) => l.ledger === 'CAPITAL_ACCOUNT')!;
    expect(suspense).toBeDefined();
    expect(toFixedString(suspense.credit)).toBe('70000.00');
    expect(suspense.narration).toBe('Opening difference');
    expect(e.totalDebit.equals(e.totalCredit)).toBe(true);
  });

  it('puts the difference on the debit side when credits exceed debits', () => {
    const e = opening([{ ledgerCode: 'CREDITORS', amount: '8000' }]);
    const suspense = e.lines.find((l) => l.ledger === 'CAPITAL_ACCOUNT')!;
    expect(toFixedString(suspense.debit)).toBe('8000.00');
  });

  it('adds no suspense line when the balances already tie', () => {
    const e = opening([
      { ledgerCode: 'CASH', amount: '1000' },
      { ledgerCode: 'CAPITAL_ACCOUNT', amount: '1000' },
    ]);
    expect(e.lines).toHaveLength(2);
  });

  it('flips a negative balance rather than refusing it (overdrawn bank)', () => {
    const e = opening([
      { ledgerCode: 'BANK', amount: '-2500' },
      { ledgerCode: 'CAPITAL_ACCOUNT', amount: '-2500' },
    ]);
    const bank = e.lines.find((l) => l.ledger === 'BANK')!;
    expect(toFixedString(bank.credit)).toBe('2500.00');
    expect(toFixedString(bank.debit)).toBe('0.00');
  });

  it('carries a party onto a debtor opening balance, for ageing', () => {
    const e = opening([
      { ledgerCode: 'DEBTORS', amount: '500', partyId: 'cust-9' },
    ]);
    expect(e.lines.find((l) => l.ledger === 'DEBTORS')!.partyId).toBe('cust-9');
  });

  it('skips zero balances', () => {
    const e = opening([
      { ledgerCode: 'CASH', amount: '100' },
      { ledgerCode: 'BANK', amount: '0' },
    ]);
    expect(e.lines.map((l) => l.ledger)).not.toContain('BANK');
  });

  it('refuses an empty set rather than writing an empty voucher', () => {
    expect(() => opening([])).toThrow(InvalidVoucherError);
  });

  it('produces a Balance Sheet that balances', () => {
    const e = opening([
      { ledgerCode: 'CASH', amount: '15000' },
      { ledgerCode: 'STOCK_IN_HAND', amount: '42000' },
      { ledgerCode: 'DEBTORS', amount: '8000', partyId: 'c1' },
      { ledgerCode: 'CREDITORS', amount: '11000', partyId: 'v1' },
    ]);
    const bs = balanceSheet([e]);
    expect(bs.balances).toBe(true);
    expect(toFixedString(bs.difference)).toBe('0.00');
    expect(trialBalance([e]).ties).toBe(true);
  });
});

describe('reversal', () => {
  const invoice = postDocument({
    sourceType: 'SALES_INVOICE',
    sourceId: 'inv-1',
    number: 'INV-00001',
    date: DATE,
    partyId: 'cust-1',
    taxableValue: '1000.00',
    tax: { cgst: '90.00', sgst: '90.00' },
    roundOff: '0.00',
    total: '1180.00',
  });

  it('mirrors every line', () => {
    const r = reverseEntry(invoice);
    expect(r.lines).toHaveLength(invoice.lines.length);

    for (let i = 0; i < invoice.lines.length; i++) {
      expect(r.lines[i].ledger).toBe(invoice.lines[i].ledger);
      expect(r.lines[i].debit.equals(invoice.lines[i].credit)).toBe(true);
      expect(r.lines[i].credit.equals(invoice.lines[i].debit)).toBe(true);
    }
  });

  it('keeps the party, so the reversal lands in the same ageing bucket', () => {
    const r = reverseEntry(invoice);
    const debtors = r.lines.find((l) => l.ledger === 'DEBTORS')!;
    expect(debtors.partyId).toBe('cust-1');
    expect(toFixedString(debtors.credit)).toBe('1180.00');
  });

  it('nets the original to nothing', () => {
    const r = reverseEntry(invoice);
    const tb = trialBalance([invoice, r]);
    expect(tb.ties).toBe(true);
    // Every row is zero: the pair cancels exactly, with no residual.
    for (const row of tb.rows) {
      expect(toFixedString(row.debit)).toBe('0.00');
      expect(toFixedString(row.credit)).toBe('0.00');
    }
  });

  it('explains itself in the narration', () => {
    expect(reverseEntry(invoice).voucher.narration).toBe(
      'Reversal of SALES INV-00001',
    );
  });

  it('takes a correction date, so the reversal lands in an open period', () => {
    const later = new Date('2026-05-01T00:00:00.000Z');
    const r = reverseEntry(invoice, { date: later, number: 'INV-00001-R' });
    expect(r.voucher.date).toBe(later);
    expect(r.voucher.number).toBe('INV-00001-R');
    // The source is unchanged: this still reverses that invoice.
    expect(r.sourceId).toBe('inv-1');
  });

  it('is its own inverse', () => {
    const twice = reverseEntry(reverseEntry(invoice));
    for (let i = 0; i < invoice.lines.length; i++) {
      expect(twice.lines[i].debit.equals(invoice.lines[i].debit)).toBe(true);
      expect(twice.lines[i].credit.equals(invoice.lines[i].credit)).toBe(true);
    }
  });

  it('reverses a manual voucher too', () => {
    const jv = manual([
      { ledgerCode: 'ROUND_OFF', side: 'DEBIT', amount: '12.34' },
      { ledgerCode: 'CASH', side: 'CREDIT', amount: '12.34' },
    ]);
    const r = reverseEntry(jv);
    expect(r.sourceType).toBe('MANUAL');
    expect(entriesBalance([jv, r]).ties).toBe(true);
  });
});

describe('entriesBalance', () => {
  it('reports the aggregate and whether it ties', () => {
    const b = entriesBalance([
      manual([
        { ledgerCode: 'CASH', side: 'DEBIT', amount: '10' },
        { ledgerCode: 'SALES', side: 'CREDIT', amount: '10' },
      ]),
    ]);
    expect(b.ties).toBe(true);
    expect(toFixedString(b.debit)).toBe('10.00');
  });

  it('ties over an empty set', () => {
    expect(entriesBalance([]).ties).toBe(true);
  });
});
