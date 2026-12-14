import { toFixedString } from './money';
import {
  DEFAULT_CHART_OF_ACCOUNTS,
  DEFAULT_LEDGERS,
  validateChartOfAccounts,
} from './chart-of-accounts';
import { isBalanced } from './ledger';
import {
  DEFAULT_POSTING_MAP,
  DEFAULT_POSTING_RULES,
  InconsistentTotalsError,
  PostingDocument,
  PostingRule,
  UnbalancedEntryError,
  postDocument,
  postDocuments,
} from './posting';
import {
  balanceOf,
  balanceSheet,
  ledgerBalances,
  profitAndLoss,
  trialBalance,
} from './statements';
import type { DocumentType } from './ledger';

/**
 * The golden-ledger fixture.
 *
 * Roadmap risk R1: this exists *before* any real posting code, because
 * section 2.5 found zero tests on the money path and Phase 0 rewrites exactly
 * that code. The point is not coverage, it is a fixed reference: a scripted
 * set of documents whose Trial Balance, P&L and Balance Sheet figures are
 * written out to the paise and asserted literally. If a later change to the
 * posting rules, the chart, or the money helpers moves any figure, a named
 * number changes here and someone has to justify it.
 *
 * Figures are asserted as fixed-2dp strings rather than as Decimals so a
 * failure prints `"9941.00" != "9940.59"` instead of two object dumps, and so
 * no assertion can accidentally pass through a float comparison.
 *
 * The seven documents were chosen to cover every case in the plan that can
 * move a figure:
 *
 *   D1  intra-state sale, CGST + SGST, total already whole  -- the base case
 *   D2  inter-state sale, IGST, total needs rupee rounding  -- section 2.1,
 *       the live bug; the 41 paise has to land in Round Off or nothing ties
 *   D3  intra-state purchase, Input CGST + SGST            -- the ITC side
 *   D4  part payment received into bank against D1          -- leaves a
 *       debtor balance, so the Balance Sheet is not trivially empty
 *   D5  credit note against D1, intra-state                 -- reverses tax,
 *       and must reduce turnover rather than inflate expenses
 *   D6  part payment made from bank                          -- creditor side
 *   D7  debit note to the supplier                           -- chosen to
 *       clear Sundry Creditors to exactly zero, which proves a ledger with
 *       movement on both sides and a nil balance still appears on the Trial
 *       Balance and still ties
 */

const PARTY_CUSTOMER = 'cust-001';
const PARTY_SUPPLIER = 'supp-001';
const DATE = new Date('2026-04-15T00:00:00.000Z');

export const GOLDEN_DOCUMENTS: readonly PostingDocument[] = [
  {
    // D1 -- intra-state sale. 10,000 @ 18% split 9% CGST + 9% SGST.
    sourceType: 'SALES_INVOICE',
    sourceId: 'inv-1',
    number: 'INV-00001',
    date: DATE,
    partyId: PARTY_CUSTOMER,
    taxableValue: '10000.00',
    tax: { cgst: '900.00', sgst: '900.00' },
    roundOff: '0.00',
    total: '11800.00',
  },
  {
    // D2 -- inter-state sale needing rupee rounding.
    // 7899.50 + 18% IGST = 1421.91 -> exact 9321.41, billed 9321.00,
    // so roundOff is -0.41 and Round Off takes a 0.41 DEBIT.
    sourceType: 'SALES_INVOICE',
    sourceId: 'inv-2',
    number: 'INV-00002',
    date: DATE,
    partyId: PARTY_CUSTOMER,
    taxableValue: '7899.50',
    tax: { igst: '1421.91' },
    roundOff: '-0.41',
    total: '9321.00',
  },
  {
    // D3 -- intra-state purchase. 5000 @ 5% split 2.5% + 2.5%.
    sourceType: 'PURCHASE_INVOICE',
    sourceId: 'pinv-1',
    number: 'PINV-00001',
    date: DATE,
    partyId: PARTY_SUPPLIER,
    taxableValue: '5000.00',
    tax: { cgst: '125.00', sgst: '125.00' },
    roundOff: '0.00',
    total: '5250.00',
  },
  {
    // D4 -- part payment against D1 (11,800 billed, 10,000 received).
    sourceType: 'PAYMENT_RECEIVED',
    sourceId: 'rcpt-1',
    number: 'RCPT-00001',
    date: DATE,
    partyId: PARTY_CUSTOMER,
    settled: '10000.00',
    instrument: 'bank',
  },
  {
    // D5 -- credit note against D1 for 1,000 + 18% intra-state.
    sourceType: 'CREDIT_NOTE',
    sourceId: 'cn-1',
    number: 'CN-00001',
    date: DATE,
    partyId: PARTY_CUSTOMER,
    taxableValue: '1000.00',
    tax: { cgst: '90.00', sgst: '90.00' },
    roundOff: '0.00',
    total: '1180.00',
  },
  {
    // D6 -- part payment to the supplier from bank.
    sourceType: 'PAYMENT_MADE',
    sourceId: 'pay-1',
    number: 'PAY-00001',
    date: DATE,
    partyId: PARTY_SUPPLIER,
    settled: '4725.00',
    instrument: 'bank',
  },
  {
    // D7 -- debit note for 500 + 5% intra-state, clearing the creditor to nil.
    sourceType: 'DEBIT_NOTE',
    sourceId: 'dn-1',
    number: 'DN-00001',
    date: DATE,
    partyId: PARTY_SUPPLIER,
    taxableValue: '500.00',
    tax: { cgst: '12.50', sgst: '12.50' },
    roundOff: '0.00',
    total: '525.00',
  },
];

const ENTRIES = postDocuments(GOLDEN_DOCUMENTS);

describe('chart of accounts', () => {
  it('is structurally consistent', () => {
    expect(validateChartOfAccounts(DEFAULT_CHART_OF_ACCOUNTS)).toEqual([]);
  });

  it('contains a ledger for every slot the posting map uses', () => {
    const codes = new Set(DEFAULT_LEDGERS.map((l) => l.code));
    for (const [slot, code] of Object.entries(DEFAULT_POSTING_MAP)) {
      expect({ slot, present: codes.has(code) }).toEqual({
        slot,
        present: true,
      });
    }
  });

  it('has a Round Off ledger, which section 2.1 makes mandatory', () => {
    expect(DEFAULT_POSTING_MAP.roundOff).toBe('ROUND_OFF');
    expect(
      DEFAULT_LEDGERS.find((l) => l.code === 'ROUND_OFF'),
    ).toBeDefined();
  });

  // --- Operating expense heads (Phase 3) ---------------------------------

  it('has operating expense heads, not just an empty expense group', () => {
    // The regression this guards is the state Phase 3 found: the expense
    // groups existed and exactly one ledger -- ROUND_OFF -- sat in them, so a
    // tenant recording rent had nothing to debit.
    const operational = DEFAULT_LEDGERS.filter(
      (l) => l.nature === 'EXPENSE' && l.code !== 'ROUND_OFF',
    );
    expect(operational.length).toBeGreaterThan(10);
  });

  it('leaves every operational expense head unreserved, so it can be regrouped', () => {
    // `reserved` stops a ledger being moved between groups, which is right for
    // one the engine posts to and wrong for one a person chooses. Whether
    // Packing or Power is direct or indirect depends on the trade, and only
    // the tenant knows -- so these must stay movable.
    const postedTo = new Set(Object.values(DEFAULT_POSTING_MAP));
    const operational = DEFAULT_LEDGERS.filter(
      (l) => l.nature === 'EXPENSE' && !postedTo.has(l.code),
    );

    expect(operational.length).toBeGreaterThan(0);
    expect(
      operational.filter((l) => l.reserved).map((l) => l.code),
    ).toEqual([]);
  });

  it('keeps freight inward direct and freight outward indirect', () => {
    // Pinned because it is the placement most likely to be "tidied" into one
    // ledger. Inward freight is part of what the goods cost and sits above
    // gross profit; outward freight is a cost of selling and sits below it.
    // Merging them leaves net profit correct and gross margin wrong, which is
    // the kind of error a P&L reader will not see.
    const find = (code: string) =>
      DEFAULT_LEDGERS.find((l) => l.code === code);

    expect(find('FREIGHT_INWARD')?.group).toBe('DIRECT_EXPENSES');
    expect(find('FREIGHT_OUTWARD')?.group).toBe('INDIRECT_EXPENSES');
  });

  it('does not route GST through Rates & Taxes', () => {
    // Rates & Taxes is for municipal and statutory levies that are genuinely
    // an expense. Output GST is a liability and input GST an asset; booking
    // either here would overstate expenses and lose the credit.
    const ratesAndTaxes = DEFAULT_LEDGERS.find(
      (l) => l.code === 'RATES_AND_TAXES',
    );
    expect(ratesAndTaxes?.nature).toBe('EXPENSE');

    const taxSlots = Object.entries(DEFAULT_POSTING_MAP)
      .filter(([slot]) => /cgst|sgst|igst|cess/i.test(slot))
      .map(([, code]) => code);
    expect(taxSlots).not.toContain('RATES_AND_TAXES');
    expect(taxSlots.length).toBeGreaterThan(0);
  });
});

describe('golden ledger: every entry', () => {
  it('posts one entry per document, with the expected voucher type', () => {
    expect(ENTRIES.map((e) => `${e.voucher.number}:${e.voucher.type}`)).toEqual([
      'INV-00001:SALES',
      'INV-00002:SALES',
      'PINV-00001:PURCHASE',
      'RCPT-00001:RECEIPT',
      'CN-00001:CREDIT_NOTE',
      'PAY-00001:PAYMENT',
      'DN-00001:DEBIT_NOTE',
    ]);
  });

  it('balances exactly, debit for debit', () => {
    for (const entry of ENTRIES) {
      expect(isBalanced(entry.lines)).toBe(true);
      expect(toFixedString(entry.totalDebit)).toBe(
        toFixedString(entry.totalCredit),
      );
    }
  });

  it('never puts an amount on both sides of one line', () => {
    for (const line of ENTRIES.flatMap((e) => e.lines)) {
      expect(line.debit.isZero() || line.credit.isZero()).toBe(true);
      expect(line.debit.isNegative()).toBe(false);
      expect(line.credit.isNegative()).toBe(false);
    }
  });

  it('carries the party onto the debtor and creditor lines', () => {
    const partyLines = ENTRIES.flatMap((e) => e.lines).filter((l) =>
      ['DEBTORS', 'CREDITORS'].includes(l.ledger),
    );
    // One per document: all seven touch either a debtor or a creditor.
    expect(partyLines.length).toBe(7);
    expect(partyLines.every((l) => Boolean(l.partyId))).toBe(true);
  });
});

describe('golden ledger: individual entries', () => {
  it('D1 intra-state sale posts debtor, sales and the two output taxes', () => {
    const entry = ENTRIES[0];
    expect(
      entry.lines.map(
        (l) =>
          `${l.ledger} Dr ${toFixedString(l.debit)} Cr ${toFixedString(
            l.credit,
          )}`,
      ),
    ).toEqual([
      'DEBTORS Dr 11800.00 Cr 0.00',
      'SALES Dr 0.00 Cr 10000.00',
      'OUTPUT_CGST Dr 0.00 Cr 900.00',
      'OUTPUT_SGST Dr 0.00 Cr 900.00',
    ]);
  });

  it('D2 books the 41 paise rounding difference to Round Off as a debit', () => {
    const entry = ENTRIES[1];
    const roundOff = entry.lines.find((l) => l.ledger === 'ROUND_OFF');

    // The bill is rounded DOWN from 9321.41 to 9321.00, so the business
    // forgoes 41 paise: a debit to Round Off, not a credit. A credit here
    // would tie arithmetically and misstate the P&L by 82 paise.
    expect(roundOff).toBeDefined();
    expect(toFixedString(roundOff!.debit)).toBe('0.41');
    expect(toFixedString(roundOff!.credit)).toBe('0.00');

    expect(toFixedString(entry.totalDebit)).toBe('9321.41');
    expect(toFixedString(entry.totalCredit)).toBe('9321.41');
  });

  it('D5 credit note debits Sales Return and reverses output tax', () => {
    const entry = ENTRIES[4];
    expect(
      entry.lines.map(
        (l) =>
          `${l.ledger} Dr ${toFixedString(l.debit)} Cr ${toFixedString(
            l.credit,
          )}`,
      ),
    ).toEqual([
      'SALES_RETURN Dr 1000.00 Cr 0.00',
      'OUTPUT_CGST Dr 90.00 Cr 0.00',
      'OUTPUT_SGST Dr 90.00 Cr 0.00',
      'DEBTORS Dr 0.00 Cr 1180.00',
    ]);
  });

  it('D7 debit note reverses input tax and credits Purchase Return', () => {
    const entry = ENTRIES[6];
    expect(
      entry.lines.map(
        (l) =>
          `${l.ledger} Dr ${toFixedString(l.debit)} Cr ${toFixedString(
            l.credit,
          )}`,
      ),
    ).toEqual([
      'CREDITORS Dr 525.00 Cr 0.00',
      'PURCHASE_RETURN Dr 0.00 Cr 500.00',
      'INPUT_CGST Dr 0.00 Cr 12.50',
      'INPUT_SGST Dr 0.00 Cr 12.50',
    ]);
  });
});

describe('golden ledger: ledger balances', () => {
  // Net balance per ledger, debit-positive. These are the authoritative
  // figures; every statement below is derived from them.
  const EXPECTED: Record<string, string> = {
    SALES: '-17899.50',
    SALES_RETURN: '1000.00',
    PURCHASES: '5000.00',
    PURCHASE_RETURN: '-500.00',
    DEBTORS: '9941.00', // 11800.00 + 9321.00 - 10000.00 - 1180.00
    CREDITORS: '0.00', //  4725.00 + 525.00 - 5250.00
    OUTPUT_CGST: '-810.00', // 900.00 - 90.00
    OUTPUT_SGST: '-810.00',
    OUTPUT_IGST: '-1421.91',
    INPUT_CGST: '112.50', // 125.00 - 12.50
    INPUT_SGST: '112.50',
    BANK: '5275.00', // 10000.00 - 4725.00
    ROUND_OFF: '0.41',
  };

  it('matches the expected net balance for every ledger with movement', () => {
    const actual = Object.fromEntries(
      ledgerBalances(ENTRIES).map((b) => [b.ledger, toFixedString(b.net)]),
    );
    expect(actual).toEqual(EXPECTED);
  });

  it('answers a single-ledger query the same way', () => {
    expect(toFixedString(balanceOf(ENTRIES, 'DEBTORS'))).toBe('9941.00');
    expect(toFixedString(balanceOf(ENTRIES, 'CASH'))).toBe('0.00');
  });
});

describe('golden ledger: Trial Balance', () => {
  const tb = trialBalance(ENTRIES);

  it('ties to exactly zero', () => {
    expect(toFixedString(tb.difference)).toBe('0.00');
    expect(tb.ties).toBe(true);
  });

  it('totals 21441.41 on each side', () => {
    expect(toFixedString(tb.totalDebit)).toBe('21441.41');
    expect(toFixedString(tb.totalCredit)).toBe('21441.41');
  });

  it('presents each balance on one side only', () => {
    expect(
      tb.rows.map(
        (r) =>
          `${r.ledger} ${toFixedString(r.debit)} ${toFixedString(r.credit)}`,
      ),
    ).toEqual([
      'SALES 0.00 17899.50',
      'SALES_RETURN 1000.00 0.00',
      'PURCHASES 5000.00 0.00',
      'PURCHASE_RETURN 0.00 500.00',
      'DEBTORS 9941.00 0.00',
      'CREDITORS 0.00 0.00',
      'OUTPUT_CGST 0.00 810.00',
      'OUTPUT_SGST 0.00 810.00',
      'OUTPUT_IGST 0.00 1421.91',
      'INPUT_CGST 112.50 0.00',
      'INPUT_SGST 112.50 0.00',
      'BANK 5275.00 0.00',
      'ROUND_OFF 0.41 0.00',
    ]);
  });
});

describe('golden ledger: Profit & Loss', () => {
  const pl = profitAndLoss(ENTRIES);

  it('nets Sales Return against turnover', () => {
    expect(
      pl.income.map((l) => `${l.ledger} ${toFixedString(l.amount)}`),
    ).toEqual(['SALES 17899.50', 'SALES_RETURN -1000.00']);
    expect(toFixedString(pl.totalIncome)).toBe('16899.50');
  });

  it('nets Purchase Return against cost and includes Round Off', () => {
    expect(
      pl.expenses.map((l) => `${l.ledger} ${toFixedString(l.amount)}`),
    ).toEqual([
      'PURCHASES 5000.00',
      'PURCHASE_RETURN -500.00',
      'ROUND_OFF 0.41',
    ]);
    expect(toFixedString(pl.totalExpenses)).toBe('4500.41');
  });

  it('reports a net profit of 12399.09', () => {
    expect(toFixedString(pl.netProfit)).toBe('12399.09');
  });
});

describe('golden ledger: Balance Sheet', () => {
  const bs = balanceSheet(ENTRIES);

  it('reports assets of 15441.00', () => {
    expect(
      bs.assets.map((l) => `${l.ledger} ${toFixedString(l.amount)}`),
    ).toEqual([
      'DEBTORS 9941.00',
      'INPUT_CGST 112.50',
      'INPUT_SGST 112.50',
      'BANK 5275.00',
    ]);
    expect(toFixedString(bs.totalAssets)).toBe('15441.00');
  });

  it('reports liabilities of 3041.91, all of it unpaid output GST', () => {
    expect(
      bs.liabilities.map((l) => `${l.ledger} ${toFixedString(l.amount)}`),
    ).toEqual([
      'CREDITORS 0.00',
      'OUTPUT_CGST 810.00',
      'OUTPUT_SGST 810.00',
      'OUTPUT_IGST 1421.91',
    ]);
    expect(toFixedString(bs.totalLiabilities)).toBe('3041.91');
  });

  it('balances exactly: 15441.00 = 3041.91 + 0.00 + 12399.09', () => {
    expect(toFixedString(bs.totalEquity)).toBe('0.00');
    expect(toFixedString(bs.netProfit)).toBe('12399.09');
    expect(toFixedString(bs.difference)).toBe('0.00');
    expect(bs.balances).toBe(true);
  });
});

describe('the engine refuses bad input', () => {
  it('throws on an unbalanced entry, with both totals in the message', () => {
    // A deliberately broken rulebook: debit the full total but credit only
    // the taxable value. This is the class of mistake a hand-written
    // if/else posting path makes, and the balance check is what catches it.
    const broken: Record<DocumentType, PostingRule> = {
      ...DEFAULT_POSTING_RULES,
      SALES_INVOICE: {
        voucherType: 'SALES',
        instructions: [
          { target: 'debtors', side: 'DEBIT', amount: 'total' },
          { target: 'sales', side: 'CREDIT', amount: 'taxableValue' },
        ],
      },
    };

    expect(() => postDocument(GOLDEN_DOCUMENTS[0], { rules: broken })).toThrow(
      UnbalancedEntryError,
    );
    expect(() => postDocument(GOLDEN_DOCUMENTS[0], { rules: broken })).toThrow(
      /debits 11800.00 != credits 10000.00 \(difference 1800.00\)/,
    );
  });

  it('throws when the document total does not equal taxable + tax + roundOff', () => {
    expect(() =>
      postDocument({
        ...GOLDEN_DOCUMENTS[0],
        total: '11800.01',
      }),
    ).toThrow(InconsistentTotalsError);
  });

  it('rejects a round-off larger than half a rupee, which is a plug', () => {
    expect(() =>
      postDocument({
        sourceType: 'SALES_INVOICE',
        sourceId: 'inv-bad',
        number: 'INV-BAD',
        date: DATE,
        taxableValue: '100.00',
        tax: { cgst: '9.00', sgst: '9.00' },
        roundOff: '5.00',
        total: '123.00',
      }),
    ).toThrow(/exceeds half a rupee/);
  });

  it('refuses a receipt with no instrument', () => {
    const { instrument, ...noInstrument } = GOLDEN_DOCUMENTS[3];
    expect(() => postDocument(noInstrument)).toThrow(/needs an instrument/);
  });

  it('refuses a posting map with a missing slot', () => {
    const { sales, ...incomplete } = DEFAULT_POSTING_MAP;
    expect(() =>
      postDocument(GOLDEN_DOCUMENTS[0], { map: incomplete as never }),
    ).toThrow(/no ledger for slot "sales"/);
  });

  it('refuses a journal line posting to an unknown ledger', () => {
    const entry = postDocument(GOLDEN_DOCUMENTS[0], {
      map: { ...DEFAULT_POSTING_MAP, sales: 'NOT_A_LEDGER' },
    });
    expect(() => trialBalance([entry])).toThrow(/not in the chart of accounts/);
  });
});

describe('rounding either way is symmetric', () => {
  // The mirror of D2: a bill rounded UP credits Round Off. Asserted here
  // rather than added to the fixture so the headline figures stay stable.
  it('credits Round Off when the bill rounds up', () => {
    const entry = postDocument({
      sourceType: 'SALES_INVOICE',
      sourceId: 'inv-up',
      number: 'INV-UP',
      date: DATE,
      taxableValue: '1000.70',
      tax: { cgst: '90.06', sgst: '90.06' },
      roundOff: '0.18',
      total: '1181.00',
    });

    const roundOff = entry.lines.find((l) => l.ledger === 'ROUND_OFF')!;
    expect(toFixedString(roundOff.credit)).toBe('0.18');
    expect(toFixedString(roundOff.debit)).toBe('0.00');
    expect(isBalanced(entry.lines)).toBe(true);
  });

  it('omits the Round Off line entirely when the total is already whole', () => {
    expect(
      ENTRIES[0].lines.some((l) => l.ledger === 'ROUND_OFF'),
    ).toBe(false);
  });
});

describe('cost of goods, when supplied', () => {
  it('relieves stock as a balanced pair without disturbing the rest', () => {
    const entry = postDocument({
      ...GOLDEN_DOCUMENTS[0],
      sourceId: 'inv-cogs',
      cogs: '6500.00',
    });

    const stock = entry.lines.find((l) => l.ledger === 'STOCK_IN_HAND')!;
    const cogs = entry.lines.find((l) => l.ledger === 'COGS')!;
    expect(toFixedString(cogs.debit)).toBe('6500.00');
    expect(toFixedString(stock.credit)).toBe('6500.00');
    expect(toFixedString(entry.totalDebit)).toBe('18300.00');
    expect(isBalanced(entry.lines)).toBe(true);
  });
});
