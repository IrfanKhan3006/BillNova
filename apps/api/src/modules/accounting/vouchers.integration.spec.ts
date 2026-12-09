import { PrismaClient } from '@prisma/client';

import { ChartOfAccountsService } from './chart-of-accounts.service';
import { PostingService } from './posting.service';
import { LedgerReportsService } from './ledger-reports.service';
import { VouchersService } from './vouchers.service';

/**
 * Manual vouchers and opening balances, against a real database.
 *
 * `voucher.spec.ts` in the engine proves what a valid voucher is. This proves
 * the rest: that numbering does not collide, that a voucher a user typed lands
 * in the Day Book, that reversal is the only correction, and that opening
 * balances can be replaced without doubling the tenant's capital.
 *
 * Skipped unless LEDGER_TEST_DATABASE_URL names a throwaway database -- see
 * posting.integration.spec.ts for the setup.
 */

const url = process.env.LEDGER_TEST_DATABASE_URL;
const describeIfDb = url ? describe : describe.skip;

describeIfDb('vouchers, against Postgres', () => {
  let prisma: PrismaClient;
  let chart: ChartOfAccountsService;
  let posting: PostingService;
  let reports: LedgerReportsService;
  let vouchers: VouchersService;

  let tenantId: string;
  let customerId: string;

  /** A fiscal-year service that never locks, so these tests isolate vouchers. */
  const openPeriods: any = {
    assertPeriodOpen: async () => undefined,
    assertPeriodOpenForEdit: async () => undefined,
  };

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    chart = new ChartOfAccountsService(prisma as any);
    posting = new PostingService(prisma as any, chart);
    reports = new LedgerReportsService(prisma as any, chart);
    vouchers = new VouchersService(
      prisma as any,
      chart,
      posting,
      openPeriods,
    );
  });

  beforeEach(async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const tenant = await prisma.tenant.create({
      data: {
        name: 'Voucher Test',
        slug: `voucher-test-${stamp}`,
        accountingEnabled: true,
      },
    });
    tenantId = tenant.id;

    const customer = await prisma.customer.create({
      data: { tenantId, name: 'Party One' },
    });
    customerId = customer.id;

    await chart.seed(tenantId);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  // ─── Manual vouchers ────────────────────────────────────────────────────

  describe('raising a voucher', () => {
    it('writes a balanced journal voucher and numbers it', async () => {
      const v = await vouchers.create(tenantId, {
        type: 'JOURNAL',
        narration: 'Rent for June',
        lines: [
          { ledgerCode: 'ROUND_OFF', side: 'DEBIT', amount: 5000 },
          { ledgerCode: 'CASH', side: 'CREDIT', amount: 5000 },
        ],
      });

      expect(v.voucherType).toBe('JOURNAL');
      expect(v.voucherNumber).toMatch(/^JV-\d{5}$/);
      expect(v.isManual).toBe(true);
      expect(v.totalDebit).toBe(5000);
      expect(v.totalCredit).toBe(5000);
      expect(v.lines).toHaveLength(2);

      const tb = await reports.trialBalance(tenantId);
      expect(tb.ties).toBe(true);
    });

    it('raises a contra between cash and bank', async () => {
      const v = await vouchers.create(tenantId, {
        type: 'CONTRA',
        lines: [
          { ledgerCode: 'BANK', side: 'DEBIT', amount: 20000 },
          { ledgerCode: 'CASH', side: 'CREDIT', amount: 20000 },
        ],
      });

      expect(v.voucherType).toBe('CONTRA');
      expect(v.voucherNumber).toMatch(/^CV-/);

      // Cash down, bank up, total assets unchanged -- which is the whole
      // point of a contra and a good check that nothing leaked into the P&L.
      const bs = await reports.balanceSheet(tenantId);
      expect(bs.balances).toBe(true);
      expect(bs.netProfit).toBe(0);
    });

    it('refuses an unbalanced voucher, naming the difference', async () => {
      await expect(
        vouchers.create(tenantId, {
          type: 'JOURNAL',
          lines: [
            { ledgerCode: 'CASH', side: 'DEBIT', amount: 100 },
            { ledgerCode: 'BANK', side: 'CREDIT', amount: 99.5 },
          ],
        }),
      ).rejects.toThrow(/does not balance.*0\.50/s);

      expect(await prisma.journalEntry.count({ where: { tenantId } })).toBe(0);
    });

    it('refuses a sales voucher: that has to come from an invoice', async () => {
      await expect(
        vouchers.create(tenantId, {
          type: 'SALES' as any,
          lines: [
            { ledgerCode: 'DEBTORS', side: 'DEBIT', amount: 100, partyId: customerId },
            { ledgerCode: 'SALES', side: 'CREDIT', amount: 100 },
          ],
        }),
      ).rejects.toThrow(/cannot be raised by hand/);
    });

    it('refuses an unknown ledger before it consumes a number', async () => {
      await expect(
        vouchers.create(tenantId, {
          type: 'JOURNAL',
          lines: [
            { ledgerCode: 'NO_SUCH_LEDGER', side: 'DEBIT', amount: 10 },
            { ledgerCode: 'CASH', side: 'CREDIT', amount: 10 },
          ],
        }),
      ).rejects.toThrow(/No ledger "NO_SUCH_LEDGER"/);

      // The number was not burned: the next good voucher is still the first.
      const ok = await vouchers.create(tenantId, {
        type: 'JOURNAL',
        lines: [
          { ledgerCode: 'ROUND_OFF', side: 'DEBIT', amount: 1 },
          { ledgerCode: 'CASH', side: 'CREDIT', amount: 1 },
        ],
      });
      expect(ok.voucherNumber).toBe('JV-00001');
    });

    it('refuses a debtors line with no party', async () => {
      await expect(
        vouchers.create(tenantId, {
          type: 'RECEIPT',
          lines: [
            { ledgerCode: 'CASH', side: 'DEBIT', amount: 500 },
            { ledgerCode: 'DEBTORS', side: 'CREDIT', amount: 500 },
          ],
        }),
      ).rejects.toThrow(/no customer or supplier against it/);
    });

    it('accepts a receipt that settles two parties at once', async () => {
      const second = await prisma.customer.create({
        data: { tenantId, name: 'Party Two' },
      });

      const v = await vouchers.create(tenantId, {
        type: 'RECEIPT',
        lines: [
          { ledgerCode: 'CASH', side: 'DEBIT', amount: 300 },
          { ledgerCode: 'DEBTORS', side: 'CREDIT', amount: 100, partyId: customerId },
          { ledgerCode: 'DEBTORS', side: 'CREDIT', amount: 200, partyId: second.id },
        ],
      });

      expect(v.lines).toHaveLength(3);

      // The party dimension is what makes this reportable without a ledger
      // per customer -- roadmap Q4.
      const parties = await reports.partyBalances(tenantId, 'DEBTORS');
      expect(parties.rows).toHaveLength(2);
      expect(parties.rows.map((r) => r.name).sort()).toEqual([
        'Party One',
        'Party Two',
      ]);
    });

    it('numbers consecutive vouchers without collision', async () => {
      const numbers: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        const v = await vouchers.create(tenantId, {
          type: 'JOURNAL',
          lines: [
            { ledgerCode: 'ROUND_OFF', side: 'DEBIT', amount: i + 1 },
            { ledgerCode: 'CASH', side: 'CREDIT', amount: i + 1 },
          ],
        });
        numbers.push(v.voucherNumber);
      }

      expect(new Set(numbers).size).toBe(5);
      expect(numbers).toEqual([
        'JV-00001', 'JV-00002', 'JV-00003', 'JV-00004', 'JV-00005',
      ]);
    });

    it('shows up in the Day Book as a manual voucher', async () => {
      await vouchers.create(tenantId, {
        type: 'JOURNAL',
        narration: 'Depreciation',
        lines: [
          { ledgerCode: 'ROUND_OFF', side: 'DEBIT', amount: 750 },
          { ledgerCode: 'CASH', side: 'CREDIT', amount: 750 },
        ],
      });

      const db = await reports.dayBook(tenantId);
      expect(db.total).toBe(1);
      expect(db.entries[0].isManual).toBe(true);
      expect(db.entries[0].narration).toBe('Depreciation');
    });
  });

  // ─── Reversal ───────────────────────────────────────────────────────────

  describe('reversing a voucher', () => {
    const raise = () =>
      vouchers.create(tenantId, {
        type: 'JOURNAL',
        lines: [
          { ledgerCode: 'ROUND_OFF', side: 'DEBIT', amount: 1234.56 },
          { ledgerCode: 'CASH', side: 'CREDIT', amount: 1234.56 },
        ],
      });

    it('nets it to nothing and keeps both entries', async () => {
      const v = await raise();
      await vouchers.reverse(tenantId, v.id);

      expect(await prisma.journalEntry.count({ where: { tenantId } })).toBe(2);

      const tb = await reports.trialBalance(tenantId);
      expect(tb.ties).toBe(true);
      for (const row of tb.rows) {
        expect(row.debit).toBe(0);
        expect(row.credit).toBe(0);
      }
    });

    it('refuses to reverse the same voucher twice', async () => {
      const v = await raise();
      await vouchers.reverse(tenantId, v.id);
      await expect(vouchers.reverse(tenantId, v.id)).rejects.toThrow(
        /already been reversed/,
      );
    });

    it('refuses to reverse a reversal', async () => {
      const v = await raise();
      const r = await vouchers.reverse(tenantId, v.id);
      await expect(vouchers.reverse(tenantId, r.id)).rejects.toThrow(
        /cannot itself be reversed/,
      );
    });

    it('refuses to reverse a document-sourced entry from here', async () => {
      // A bill's entry is corrected by editing or cancelling the bill, not by
      // reaching into the ledger, or the two would disagree.
      const customer = await prisma.customer.findFirst({ where: { tenantId } });
      const invoice = await prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer!.id,
          invoiceNumber: 'INV-V1',
          date: new Date(),
          dueDate: new Date(),
          status: 'SENT',
          subTotal: 100, taxAmount: 18, roundOff: 0, totalAmount: 118,
          amountDue: 118,
        },
      });

      const posted = await prisma.$transaction((tx) =>
        posting.postDocument(tx, {
          tenantId,
          doc: {
            sourceType: 'SALES_INVOICE',
            sourceId: invoice.id,
            number: invoice.invoiceNumber,
            date: invoice.date,
            partyId: customer!.id,
            taxableValue: 100,
            tax: { cgst: 9, sgst: 9 },
            roundOff: 0,
            total: 118,
          },
        }),
      );

      await expect(
        vouchers.reverse(tenantId, posted.entryId),
      ).rejects.toThrow(/came from a document/);
    });
  });

  // ─── Opening balances ───────────────────────────────────────────────────

  describe('opening balances', () => {
    it('posts them as one voucher and leaves the sheet balanced', async () => {
      const v = await vouchers.setOpeningBalances(tenantId, {
        balances: [
          { ledgerCode: 'CASH', amount: 15000 },
          { ledgerCode: 'BANK', amount: 85000 },
          { ledgerCode: 'STOCK_IN_HAND', amount: 42000 },
          { ledgerCode: 'DEBTORS', amount: 8000, partyId: customerId },
        ],
      });

      expect(v.voucherType).toBe('OPENING_BALANCE');
      expect(v.totalDebit).toBe(v.totalCredit);

      const bs = await reports.balanceSheet(tenantId);
      expect(bs.balances).toBe(true);
      expect(bs.totalAssets).toBe(150000);
      // The unmatched difference became capital -- a named, visible figure.
      expect(bs.totalEquity).toBe(150000);
    });

    it('requires a party on a debtors opening balance', async () => {
      await expect(
        vouchers.setOpeningBalances(tenantId, {
          balances: [{ ledgerCode: 'DEBTORS', amount: 500 }],
        }),
      ).rejects.toThrow(/needs a customer or supplier/);
    });

    it('replaces rather than doubling, when run a second time', async () => {
      await vouchers.setOpeningBalances(tenantId, {
        balances: [{ ledgerCode: 'CASH', amount: 10000 }],
      });

      let bs = await reports.balanceSheet(tenantId);
      expect(bs.totalAssets).toBe(10000);

      // The tenant got it wrong and types it again. Stacking a second voucher
      // on the first would silently double their capital.
      await vouchers.setOpeningBalances(tenantId, {
        balances: [{ ledgerCode: 'CASH', amount: 25000 }],
      });

      bs = await reports.balanceSheet(tenantId);
      expect(bs.totalAssets).toBe(25000);
      expect(bs.balances).toBe(true);

      const tb = await reports.trialBalance(tenantId);
      expect(tb.ties).toBe(true);
    });

    it('keeps the stated figure on the ledger row, for the setup screen', async () => {
      await vouchers.setOpeningBalances(tenantId, {
        balances: [{ ledgerCode: 'CASH', amount: 7500 }],
      });

      const cash = await prisma.ledger.findFirst({
        where: { tenantId, code: 'CASH' },
      });
      expect(cash!.openingBalance.toFixed(2)).toBe('7500.00');
    });

    it('does not double-count the ledger row and the voucher', async () => {
      // The row is the input and the voucher is the record. If the statements
      // read both, every opening balance would appear twice.
      await vouchers.setOpeningBalances(tenantId, {
        balances: [{ ledgerCode: 'CASH', amount: 1000 }],
      });

      const gl = await reports.generalLedger(tenantId, 'CASH');
      expect(gl!.closing).toBe(1000);

      const bs = await reports.balanceSheet(tenantId);
      expect(bs.totalAssets).toBe(1000);
    });
  });

  // ─── The posting map ────────────────────────────────────────────────────

  describe('the posting map', () => {
    it('defaults with no rows at all', async () => {
      expect(
        await prisma.postingMapEntry.count({ where: { tenantId } }),
      ).toBe(0);

      const map = await chart.postingMap(tenantId);
      expect(map.sales).toBe('SALES');
    });

    it('points a slot at a tenant ledger, and posting follows', async () => {
      const takings = await chart.createLedger(tenantId, {
        code: 'SHOP_TAKINGS',
        name: 'Shop Takings',
        groupCode: 'DIRECT_INCOME',
      });
      expect(takings.nature).toBe('INCOME');

      await chart.setSlot(tenantId, 'sales', 'SHOP_TAKINGS');
      expect((await chart.postingMap(tenantId)).sales).toBe('SHOP_TAKINGS');

      const customer = await prisma.customer.findFirst({ where: { tenantId } });
      const invoice = await prisma.invoice.create({
        data: {
          tenantId, customerId: customer!.id,
          invoiceNumber: 'INV-MAP', date: new Date(), dueDate: new Date(),
          status: 'SENT',
          subTotal: 200, taxAmount: 36, roundOff: 0, totalAmount: 236,
          amountDue: 236,
        },
      });

      await prisma.$transaction((tx) =>
        posting.postDocument(tx, {
          tenantId,
          doc: {
            sourceType: 'SALES_INVOICE',
            sourceId: invoice.id,
            number: 'INV-MAP',
            date: invoice.date,
            partyId: customer!.id,
            taxableValue: 200,
            tax: { cgst: 18, sgst: 18 },
            roundOff: 0,
            total: 236,
          },
        }),
      );

      const line = await prisma.journalLine.findFirst({
        where: { tenantId, ledgerCode: 'SHOP_TAKINGS' },
      });
      expect(line!.credit.toFixed(2)).toBe('200.00');
    });

    it('refuses a slot aimed at a ledger that does not exist', async () => {
      await expect(
        chart.setSlot(tenantId, 'sales', 'NOPE'),
      ).rejects.toThrow(/No ledger "NOPE"/);
    });

    it('refuses an unknown slot name', async () => {
      await expect(
        chart.setSlot(tenantId, 'notASlot', 'SALES'),
      ).rejects.toThrow(/is not a posting slot/);
    });

    it('will not move a reserved ledger out of its group', async () => {
      const sales = await prisma.ledger.findFirst({
        where: { tenantId, code: 'SALES' },
      });

      await expect(
        chart.updateLedger(tenantId, sales!.id, {
          groupCode: 'INDIRECT_EXPENSES',
        }),
      ).rejects.toThrow(/cannot be moved/);

      // But renaming is fine: the name is all a user sees.
      const renamed = await chart.updateLedger(tenantId, sales!.id, {
        name: 'Counter Sales',
      });
      expect(renamed.name).toBe('Counter Sales');
      expect(renamed.code).toBe('SALES');
    });
  });
});
