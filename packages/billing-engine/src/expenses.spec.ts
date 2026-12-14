import { allocateExpense, buildExpensePosting } from './expenses';
import { toFixedString } from './money';
import { isBalanced } from './ledger';
import { postDocument } from './posting';

const base = {
  sourceId: 'exp-1',
  number: 'EXP-00001',
  date: new Date('2026-12-12T00:00:00.000Z'),
  expenseLedgerCode: 'RENT',
  settlement: 'bank' as const,
};

const gst18 = { cgst: 900, sgst: 900 };

describe('allocateExpense', () => {
  it('keeps claimable tax out of the expense', () => {
    const a = allocateExpense({
      taxableValue: 10000,
      tax: gst18,
      itcEligible: true,
    });

    expect(toFixedString(a.expenseAmount)).toBe('10000.00');
    expect(toFixedString(a.blockedTax)).toBe('0.00');
    expect(toFixedString(a.total)).toBe('11800.00');
  });

  it('folds blocked tax into the expense, because nobody will refund it', () => {
    // s.17(5): the GST on a car, on client entertainment, on a works
    // contract is not claimable. It is part of what the thing cost.
    const a = allocateExpense({
      taxableValue: 10000,
      tax: gst18,
      itcEligible: false,
    });

    expect(toFixedString(a.expenseAmount)).toBe('11800.00');
    expect(toFixedString(a.blockedTax)).toBe('1800.00');
    expect(a.claimableTax).toEqual({});
  });

  it('charges the same total either way, so the flag can be corrected later', () => {
    // The invariant that makes the eligibility flag safe to get wrong: the
    // money that left the business does not depend on it. Only which ledger
    // holds it does.
    const eligible = allocateExpense({
      taxableValue: 10000, tax: gst18, itcEligible: true,
    });
    const blocked = allocateExpense({
      taxableValue: 10000, tax: gst18, itcEligible: false,
    });

    expect(toFixedString(eligible.total)).toBe(toFixedString(blocked.total));
  });

  it('handles an expense with no GST at all', () => {
    const a = allocateExpense({ taxableValue: 500, itcEligible: true });
    expect(toFixedString(a.expenseAmount)).toBe('500.00');
    expect(toFixedString(a.total)).toBe('500.00');
    expect(toFixedString(a.blockedTax)).toBe('0.00');
  });
});

describe('buildExpensePosting', () => {
  it('refuses an expense with no head to debit', () => {
    expect(() =>
      buildExpensePosting({
        ...base, expenseLedgerCode: '  ', taxableValue: 100, itcEligible: true,
      }),
    ).toThrow(/needs an expense head/i);
  });

  it('refuses a zero expense', () => {
    expect(() =>
      buildExpensePosting({ ...base, taxableValue: 0, itcEligible: true }),
    ).toThrow(/nothing to post/i);
  });

  it('refuses a negative expense, naming what it should have been', () => {
    expect(() =>
      buildExpensePosting({ ...base, taxableValue: -100, itcEligible: true }),
    ).toThrow(/credit note/i);
  });
});

describe('expense posting, end to end through the engine', () => {
  it('debits the chosen head by code, not through the map', () => {
    const entry = postDocument(
      buildExpensePosting({
        ...base,
        expenseLedgerCode: 'TELEPHONE_INTERNET',
        taxableValue: 10000,
        tax: gst18,
        itcEligible: true,
      }),
    );

    expect(isBalanced(entry.lines)).toBe(true);
    expect(entry.voucher.type).toBe('JOURNAL');

    const byLedger = Object.fromEntries(
      entry.lines.map((l) => [
        l.ledger,
        `Dr ${toFixedString(l.debit)} / Cr ${toFixedString(l.credit)}`,
      ]),
    );
    expect(byLedger).toEqual({
      TELEPHONE_INTERNET: 'Dr 10000.00 / Cr 0.00',
      INPUT_CGST: 'Dr 900.00 / Cr 0.00',
      INPUT_SGST: 'Dr 900.00 / Cr 0.00',
      BANK: 'Dr 0.00 / Cr 11800.00',
    });
  });

  it('posts blocked tax to the expense head and nothing to input tax', () => {
    const entry = postDocument(
      buildExpensePosting({
        ...base,
        expenseLedgerCode: 'TRAVEL_CONVEYANCE',
        taxableValue: 10000,
        tax: gst18,
        itcEligible: false,
      }),
    );

    expect(isBalanced(entry.lines)).toBe(true);
    expect(
      entry.lines.filter((l) => l.ledger.startsWith('INPUT_')),
    ).toEqual([]);

    const expenseLine = entry.lines.find(
      (l) => l.ledger === 'TRAVEL_CONVEYANCE',
    );
    expect(toFixedString(expenseLine!.debit)).toBe('11800.00');
  });

  it('credits cash, bank or the supplier according to settlement', () => {
    const credited = (settlement: 'cash' | 'bank' | 'credit') => {
      const entry = postDocument(
        buildExpensePosting({
          ...base,
          settlement,
          taxableValue: 1000,
          itcEligible: true,
          partyId: 'vendor-1',
        }),
      );
      const line = entry.lines.find((l) => !l.credit.isZero())!;
      return { ledger: line.ledger, party: line.partyId ?? null };
    };

    expect(credited('cash').ledger).toBe('CASH');
    expect(credited('bank').ledger).toBe('BANK');

    // A payable has to age against the supplier, or it never appears in a
    // creditors' outstanding list.
    expect(credited('credit')).toEqual({
      ledger: 'CREDITORS',
      party: 'vendor-1',
    });
  });

  it('posts a cash expense with no supplier at all', () => {
    // A tea bill has no vendor master and should not need one.
    const entry = postDocument(
      buildExpensePosting({
        ...base,
        settlement: 'cash',
        expenseLedgerCode: 'OFFICE_EXPENSES',
        taxableValue: 150,
        itcEligible: true,
      }),
    );

    expect(isBalanced(entry.lines)).toBe(true);
    const cash = entry.lines.find((l) => l.ledger === 'CASH')!;
    expect(cash.partyId).toBeUndefined();
  });

  it('refuses to post without a settlement', () => {
    expect(() =>
      postDocument({
        sourceType: 'EXPENSE',
        sourceId: 'exp-9',
        number: 'EXP-00009',
        date: base.date,
        expenseLedgerCode: 'RENT',
        taxableValue: 1000,
        total: 1000,
      }),
    ).toThrow(/needs a settlement/i);
  });

  it('refuses to post without an expense head', () => {
    expect(() =>
      postDocument({
        sourceType: 'EXPENSE',
        sourceId: 'exp-9',
        number: 'EXP-00009',
        date: base.date,
        settlement: 'cash',
        taxableValue: 1000,
        total: 1000,
      }),
    ).toThrow(/needs an expense ledger code/i);
  });

  it('respects a tenant that has repointed its cash ledger', () => {
    // The expense head bypasses the map; the settlement side must not.
    const entry = postDocument(
      buildExpensePosting({
        ...base, settlement: 'cash', taxableValue: 500, itcEligible: true,
      }),
      {
        map: {
          ...require('./posting').DEFAULT_POSTING_MAP,
          cash: 'PETTY_CASH',
        },
      },
    );
    expect(
      entry.lines.find((l) => !l.credit.isZero())!.ledger,
    ).toBe('PETTY_CASH');
  });
});

describe('bank account routing', () => {
  const { postDocument: post, DEFAULT_POSTING_MAP } = require('./posting');

  it('sends a bank payment to the named account, not the generic ledger', () => {
    const entry = post({
      sourceType: 'PAYMENT_MADE',
      sourceId: 'pay-1',
      number: 'PV-00001',
      date: new Date('2026-12-14T00:00:00.000Z'),
      partyId: 'vendor-1',
      settled: 5000,
      instrument: 'bank',
      bankLedgerCode: 'BANK_HDFC_CURRENT',
    });

    // PAYMENT_MADE credits the instrument -- the money left the account -- and
    // debits the supplier.
    expect(
      entry.lines.find((l: any) => !l.credit.isZero())!.ledger,
    ).toBe('BANK_HDFC_CURRENT');
  });

  it('falls back to the generic bank ledger when no account is named', () => {
    // Every payment written before bank accounts existed has no code, and its
    // history must stay where it was put.
    const entry = post({
      sourceType: 'PAYMENT_MADE',
      sourceId: 'pay-2',
      number: 'PV-00002',
      date: new Date('2026-12-14T00:00:00.000Z'),
      partyId: 'vendor-1',
      settled: 5000,
      instrument: 'bank',
    });

    expect(
      entry.lines.find((l: any) => !l.credit.isZero())!.ledger,
    ).toBe(DEFAULT_POSTING_MAP.bank);
  });

  it('ignores a bank account on a CASH payment', () => {
    // The guard that matters: a caller passing the default account on every
    // payment must not turn a cash payment into a bank one, or the cash box
    // stops matching what is physically counted.
    const entry = post({
      sourceType: 'PAYMENT_MADE',
      sourceId: 'pay-3',
      number: 'PV-00003',
      date: new Date('2026-12-14T00:00:00.000Z'),
      partyId: 'vendor-1',
      settled: 500,
      instrument: 'cash',
      bankLedgerCode: 'BANK_HDFC_CURRENT',
    });

    expect(
      entry.lines.find((l: any) => !l.credit.isZero())!.ledger,
    ).toBe(DEFAULT_POSTING_MAP.cash);
  });

  it('routes an expense settled from a named bank account', () => {
    const entry = post(
      buildExpensePosting({
        ...base,
        settlement: 'bank',
        expenseLedgerCode: 'RENT',
        taxableValue: 1000,
        itcEligible: true,
      }),
    );
    expect(
      entry.lines.find((l: any) => !l.credit.isZero())!.ledger,
    ).toBe('BANK');

    const routed = post({
      ...buildExpensePosting({
        ...base,
        settlement: 'bank',
        expenseLedgerCode: 'RENT',
        taxableValue: 1000,
        itcEligible: true,
      }),
      bankLedgerCode: 'BANK_ICICI_OD',
    });
    expect(
      routed.lines.find((l: any) => !l.credit.isZero())!.ledger,
    ).toBe('BANK_ICICI_OD');
  });
});
