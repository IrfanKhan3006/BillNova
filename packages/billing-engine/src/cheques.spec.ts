import { postDocument } from './posting';
import type { PostingDocument } from './posting';
import type { JournalLine } from './ledger';

function lines(doc: PostingDocument): readonly JournalLine[] {
  return postDocument(doc).lines;
}

const base = {
  sourceId: 'c1',
  number: 'CHQ-100',
  date: new Date('2026-12-14'),
  settled: 5000,
};

describe('cheque receipts', () => {
  it('lands an inward cheque in Cheques-in-Hand, not the bank', () => {
    const l = lines({
      ...base,
      sourceType: 'PAYMENT_RECEIVED',
      partyId: 'cust-1',
      instrument: 'chequesInHand',
    } as PostingDocument);

    const debit = l.find((x: JournalLine) => Number(x.debit) > 0)!;
    expect(debit.ledger).toBe('CHEQUES_IN_HAND');
    expect(l.some((x: JournalLine) => x.ledger === 'BANK')).toBe(false);
  });

  it('ignores a bank ledger code on an inward cheque', () => {
    // The whole point: a caller that always passes the default account must
    // not be able to put an uncleared cheque into a bank balance.
    const l = lines({
      ...base,
      sourceType: 'PAYMENT_RECEIVED',
      partyId: 'cust-1',
      instrument: 'chequesInHand',
      bankLedgerCode: 'BANK_HDFC',
    } as PostingDocument);

    expect(l.find((x: JournalLine) => Number(x.debit) > 0)!.ledger).toBe('CHEQUES_IN_HAND');
    expect(l.some((x: JournalLine) => x.ledger === 'BANK_HDFC')).toBe(false);
  });
});

describe('clearing', () => {
  it('moves the money from Cheques-in-Hand to the named account', () => {
    const l = lines({
      ...base,
      sourceType: 'CHEQUE_CLEARED',
      bankLedgerCode: 'BANK_HDFC',
    } as PostingDocument);

    expect(l.find((x: JournalLine) => Number(x.debit) > 0)!.ledger).toBe('BANK_HDFC');
    expect(l.find((x: JournalLine) => Number(x.credit) > 0)!.ledger).toBe('CHEQUES_IN_HAND');
  });

  it('touches no party: clearing is between two of our own accounts', () => {
    const l = lines({
      ...base,
      sourceType: 'CHEQUE_CLEARED',
      partyId: 'cust-1',
      bankLedgerCode: 'BANK_HDFC',
    } as PostingDocument);

    expect(l.every((x: JournalLine) => !x.partyId)).toBe(true);
  });

  it('balances', () => {
    const l = lines({
      ...base,
      sourceType: 'CHEQUE_CLEARED',
      bankLedgerCode: 'BANK_HDFC',
    } as PostingDocument);

    const dr = l.reduce((t: number, x: JournalLine) => t + Number(x.debit), 0);
    const cr = l.reduce((t: number, x: JournalLine) => t + Number(x.credit), 0);
    expect(dr).toBe(cr);
    expect(dr).toBe(5000);
  });
});

describe('bouncing', () => {
  it('puts the debt back on the customer and empties Cheques-in-Hand', () => {
    const l = lines({
      ...base,
      sourceType: 'CHEQUE_BOUNCED',
      partyId: 'cust-1',
    } as PostingDocument);

    const debit = l.find((x: JournalLine) => Number(x.debit) > 0)!;
    expect(debit.ledger).toBe('DEBTORS');
    expect(debit.partyId).toBe('cust-1');
    expect(l.find((x: JournalLine) => Number(x.credit) > 0)!.ledger).toBe('CHEQUES_IN_HAND');
  });

  it('never touches a bank ledger: the money was never there', () => {
    const l = lines({
      ...base,
      sourceType: 'CHEQUE_BOUNCED',
      partyId: 'cust-1',
      bankLedgerCode: 'BANK_HDFC',
    } as PostingDocument);

    expect(l.some((x: JournalLine) => x.ledger.startsWith('BANK'))).toBe(false);
  });

  it('a receipt then a bounce leaves Cheques-in-Hand flat', () => {
    const received = lines({
      ...base,
      sourceType: 'PAYMENT_RECEIVED',
      partyId: 'cust-1',
      instrument: 'chequesInHand',
    } as PostingDocument);
    const bounced = lines({
      ...base,
      sourceType: 'CHEQUE_BOUNCED',
      partyId: 'cust-1',
    } as PostingDocument);

    const net = [...received, ...bounced]
      .filter((x: JournalLine) => x.ledger === 'CHEQUES_IN_HAND')
      .reduce((t: number, x: JournalLine) => t + Number(x.debit) - Number(x.credit), 0);

    expect(net).toBe(0);
  });

  it('a receipt then a clear leaves Cheques-in-Hand flat too', () => {
    const received = lines({
      ...base,
      sourceType: 'PAYMENT_RECEIVED',
      partyId: 'cust-1',
      instrument: 'chequesInHand',
    } as PostingDocument);
    const cleared = lines({
      ...base,
      sourceType: 'CHEQUE_CLEARED',
      bankLedgerCode: 'BANK_HDFC',
    } as PostingDocument);

    const net = [...received, ...cleared]
      .filter((x: JournalLine) => x.ledger === 'CHEQUES_IN_HAND')
      .reduce((t: number, x: JournalLine) => t + Number(x.debit) - Number(x.credit), 0);

    expect(net).toBe(0);
  });
});

describe('outward cheques', () => {
  it('credits the bank on the day it is issued', () => {
    const l = lines({
      ...base,
      sourceType: 'PAYMENT_MADE',
      partyId: 'vend-1',
      instrument: 'bank',
      bankLedgerCode: 'BANK_HDFC',
    } as PostingDocument);

    expect(l.find((x: JournalLine) => Number(x.credit) > 0)!.ledger).toBe('BANK_HDFC');
    expect(l.some((x: JournalLine) => x.ledger === 'CHEQUES_IN_HAND')).toBe(false);
  });
});
