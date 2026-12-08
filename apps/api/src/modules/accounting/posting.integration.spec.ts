import { PrismaClient } from '@prisma/client';
import {
  DEFAULT_LEDGERS,
  postDocument,
  toFixedString,
} from '@billnova/billing-engine';

import { ChartOfAccountsService } from './chart-of-accounts.service';
import { PostingService } from './posting.service';
import { LedgerReportsService } from './ledger-reports.service';
import {
  creditNoteDoc,
  instrumentFor,
  salesInvoiceDoc,
} from './document-posting';

/**
 * The claims the pure engine tests cannot make.
 *
 * `golden-ledger.spec.ts` proves the rulebook produces a Trial Balance that
 * ties, in memory. It cannot prove that the entry survives a round trip
 * through Postgres with the right scales, that the unique index actually makes
 * re-posting idempotent, or that a Trial Balance read back out of
 * `journal_lines` agrees with the one the fixture computed. Those are
 * properties of the schema and of `PostingService`, and only a real database
 * can settle them.
 *
 * Needs a throwaway database, so it is skipped unless one is named:
 *
 *   docker run -d --name pg -e POSTGRES_PASSWORD=pw -p 55433:5432 postgres:18-alpine
 *   DATABASE_URL=... DIRECT_URL=... npx prisma migrate deploy \
 *     --schema packages/database/prisma/schema.prisma
 *   LEDGER_TEST_DATABASE_URL=postgresql://postgres:pw@localhost:55433/billcraft \
 *     npx jest posting.integration
 *
 * It creates its own tenant per run and writes. Never point it at real data.
 */

const url = process.env.LEDGER_TEST_DATABASE_URL;
const describeIfDb = url ? describe : describe.skip;

describeIfDb('the ledger, against Postgres', () => {
  let prisma: PrismaClient;
  let chart: ChartOfAccountsService;
  let posting: PostingService;
  let reports: LedgerReportsService;

  let tenantId: string;
  let customerId: string;

  const DATE = new Date('2026-06-15T00:00:00.000Z');

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    chart = new ChartOfAccountsService(prisma as any);
    posting = new PostingService(prisma as any, chart);
    reports = new LedgerReportsService(prisma as any, chart);
  });

  beforeEach(async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const tenant = await prisma.tenant.create({
      data: {
        name: 'Ledger Test',
        slug: `ledger-test-${stamp}`,
        // Statements are gated on this; posting is not.
        accountingEnabled: true,
      },
    });
    tenantId = tenant.id;

    const customer = await prisma.customer.create({
      data: { tenantId, name: 'Test Customer' },
    });
    customerId = customer.id;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  /** A sales invoice row, as the service would have written it. */
  const makeInvoice = async (over: any = {}) => {
    const n = over.invoiceNumber ?? `INV-${Math.random().toString().slice(2, 7)}`;
    return prisma.invoice.create({
      data: {
        tenantId,
        customerId,
        invoiceNumber: n,
        date: DATE,
        dueDate: DATE,
        status: 'SENT',
        subTotal: 1000,
        taxAmount: 180,
        roundOff: 0,
        totalAmount: 1180,
        amountDue: 1180,
        items: {
          create: [
            {
              name: 'Widget',
              qty: 1,
              price: 1000,
              taxRate: 18,
              taxAmount: 180,
              total: 1180,
              taxableValue: 1000,
              cgstRate: 9,
              cgstAmount: 90,
              sgstRate: 9,
              sgstAmount: 90,
            },
          ],
        },
        ...over,
      },
      include: { items: true },
    });
  };

  // ─── Seeding ────────────────────────────────────────────────────────────

  describe('seeding the chart of accounts', () => {
    it('creates every group and ledger the engine posts to', async () => {
      const result = await chart.seed(tenantId);

      expect(result.groupsCreated).toBeGreaterThan(0);
      expect(result.ledgersCreated).toBe(DEFAULT_LEDGERS.length);

      const ledgers = await chart.ledgersByCode(tenantId);
      // Every slot in the posting map must resolve, or a document type would
      // fail to post at billing time rather than here.
      const map = await chart.postingMap(tenantId);
      for (const code of Object.values(map)) {
        expect(ledgers.has(code)).toBe(true);
      }
    });

    it('keeps each ledger nature in step with its group', async () => {
      await chart.seed(tenantId);

      const rows = await prisma.ledger.findMany({
        where: { tenantId },
        include: { group: true },
      });

      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) {
        expect(r.nature).toBe(r.group.nature);
      }
    });

    it('is idempotent, and does not undo a tenant rename', async () => {
      await chart.seed(tenantId);

      await prisma.ledger.updateMany({
        where: { tenantId, code: 'SALES' },
        data: { name: 'Shop Takings' },
      });

      const second = await chart.seed(tenantId);
      expect(second.groupsCreated).toBe(0);
      expect(second.ledgersCreated).toBe(0);

      const sales = await prisma.ledger.findFirst({
        where: { tenantId, code: 'SALES' },
      });
      expect(sales!.name).toBe('Shop Takings');
    });

    it('seeds on first post, so a pre-Phase-1 tenant needs no migration', async () => {
      expect(await chart.isSeeded(tenantId)).toBe(false);

      const invoice = await makeInvoice();
      await prisma.$transaction((tx) =>
        posting.postDocument(tx, { tenantId, doc: salesInvoiceDoc(invoice) }),
      );

      expect(await chart.isSeeded(tenantId)).toBe(true);
    });
  });

  // ─── Posting ────────────────────────────────────────────────────────────

  describe('posting a sales invoice', () => {
    it('writes the entry the engine computed, to the paise', async () => {
      const invoice = await makeInvoice();

      await prisma.$transaction((tx) =>
        posting.postDocument(tx, { tenantId, doc: salesInvoiceDoc(invoice) }),
      );

      const entry = await prisma.journalEntry.findFirst({
        where: { tenantId, sourceId: invoice.id },
        include: { lines: { orderBy: { sortOrder: 'asc' } }, voucher: true },
      });

      expect(entry).not.toBeNull();
      expect(entry!.voucher.type).toBe('SALES');
      expect(entry!.voucher.number).toBe(invoice.invoiceNumber);
      expect(entry!.revision).toBe(1);

      // The same entry the pure engine builds, compared head-on.
      const expected = postDocument(salesInvoiceDoc(invoice));
      expect(entry!.lines).toHaveLength(expected.lines.length);

      for (let i = 0; i < expected.lines.length; i += 1) {
        expect(entry!.lines[i].ledgerCode).toBe(expected.lines[i].ledger);
        expect(entry!.lines[i].debit.toFixed(2)).toBe(
          toFixedString(expected.lines[i].debit),
        );
        expect(entry!.lines[i].credit.toFixed(2)).toBe(
          toFixedString(expected.lines[i].credit),
        );
      }
    });

    it('stores debits equal to credits, exactly, after the round trip', async () => {
      const invoice = await makeInvoice();
      await prisma.$transaction((tx) =>
        posting.postDocument(tx, { tenantId, doc: salesInvoiceDoc(invoice) }),
      );

      const entry = await prisma.journalEntry.findFirst({
        where: { tenantId, sourceId: invoice.id },
      });

      // Decimal equality, not a tolerance: DECIMAL(18,2) in and out.
      expect(entry!.totalDebit.equals(entry!.totalCredit)).toBe(true);
      expect(entry!.totalDebit.toFixed(2)).toBe('1180.00');
    });

    it('splits the tax into the heads the lines carried', async () => {
      const invoice = await makeInvoice();
      await prisma.$transaction((tx) =>
        posting.postDocument(tx, { tenantId, doc: salesInvoiceDoc(invoice) }),
      );

      const lines = await prisma.journalLine.findMany({ where: { tenantId } });
      const by = (code: string) => lines.find((l) => l.ledgerCode === code);

      expect(by('OUTPUT_CGST')!.credit.toFixed(2)).toBe('90.00');
      expect(by('OUTPUT_SGST')!.credit.toFixed(2)).toBe('90.00');
      // Intra-state, so no IGST line at all rather than a zero one.
      expect(by('OUTPUT_IGST')).toBeUndefined();
    });

    it('carries the customer onto the debtors line, for ageing', async () => {
      const invoice = await makeInvoice();
      await prisma.$transaction((tx) =>
        posting.postDocument(tx, { tenantId, doc: salesInvoiceDoc(invoice) }),
      );

      const debtors = await prisma.journalLine.findFirst({
        where: { tenantId, ledgerCode: 'DEBTORS' },
      });
      expect(debtors!.partyId).toBe(customerId);
    });

    it('books the rupee rounding to Round Off, so the entry still ties', async () => {
      // 1000.40 + 180.07 = 1180.47, which bills as 1180 and leaves -0.47.
      const invoice = await makeInvoice({
        subTotal: 1000.4,
        taxAmount: 180.07,
        roundOff: -0.47,
        totalAmount: 1180,
        items: {
          create: [
            {
              name: 'Odd', qty: 1, price: 1000.4, taxRate: 18,
              taxAmount: 180.07, total: 1180.47, taxableValue: 1000.4,
              cgstRate: 9, cgstAmount: 90.04, sgstRate: 9, sgstAmount: 90.03,
            },
          ],
        },
      });

      await prisma.$transaction((tx) =>
        posting.postDocument(tx, { tenantId, doc: salesInvoiceDoc(invoice) }),
      );

      const roundOff = await prisma.journalLine.findFirst({
        where: { tenantId, ledgerCode: 'ROUND_OFF' },
      });

      // A negative credit is recorded as a debit; a stored negative credit
      // would tie arithmetically but is not a thing in bookkeeping.
      expect(roundOff!.debit.toFixed(2)).toBe('0.47');
      expect(roundOff!.credit.toFixed(2)).toBe('0.00');

      const tb = await reports.trialBalance(tenantId);
      expect(tb.ties).toBe(true);
    });

    it('refuses a document whose own totals do not add up', async () => {
      const invoice = await makeInvoice({
        subTotal: 1000, taxAmount: 180, roundOff: 0, totalAmount: 9999,
      });

      await expect(
        prisma.$transaction((tx) =>
          posting.postDocument(tx, { tenantId, doc: salesInvoiceDoc(invoice) }),
        ),
      ).rejects.toThrow(/!=.*taxable/s);

      // And nothing was written: the document and its journal are one commit.
      expect(await prisma.journalEntry.count({ where: { tenantId } })).toBe(0);
    });

    it('refuses a party-ledger line with no party', async () => {
      const invoice = await makeInvoice();
      const doc = { ...salesInvoiceDoc(invoice), partyId: undefined };

      await expect(
        prisma.$transaction((tx) =>
          posting.postDocument(tx, { tenantId, doc }),
        ),
      ).rejects.toThrow(/no customer or supplier against it/);
    });
  });

  // ─── Idempotency ────────────────────────────────────────────────────────

  describe('idempotency', () => {
    it('does not double-post the same document and revision', async () => {
      const invoice = await makeInvoice();
      const doc = salesInvoiceDoc(invoice);

      const first = await prisma.$transaction((tx) =>
        posting.postDocument(tx, { tenantId, doc }),
      );
      const second = await prisma.$transaction((tx) =>
        posting.postDocument(tx, { tenantId, doc }),
      );

      expect(first.created).toBe(true);
      expect(second.created).toBe(false);
      expect(second.entryId).toBe(first.entryId);

      expect(await prisma.journalEntry.count({ where: { tenantId } })).toBe(1);
      // The real guarantee: the lines were not written twice either.
      expect(await prisma.journalLine.count({ where: { tenantId } })).toBe(4);
    });

    it('is enforced by the database, not by a flag', async () => {
      const invoice = await makeInvoice();
      await prisma.$transaction((tx) =>
        posting.postDocument(tx, { tenantId, doc: salesInvoiceDoc(invoice) }),
      );

      const entry = await prisma.journalEntry.findFirst({ where: { tenantId } });

      // Writing the duplicate directly, bypassing the service entirely.
      await expect(
        prisma.journalEntry.create({
          data: {
            tenantId,
            voucherId: entry!.voucherId,
            sourceType: 'SALES_INVOICE',
            sourceId: invoice.id,
            revision: 1,
            date: DATE,
            totalDebit: 1180,
            totalCredit: 1180,
          },
        }),
      ).rejects.toThrow();
    });

    it('survives concurrent posts of the same document', async () => {
      const invoice = await makeInvoice();
      const doc = salesInvoiceDoc(invoice);

      // Two requests racing, which a retried save or a double-clicked button
      // produces. One wins; the other must not add a second entry.
      const results = await Promise.allSettled([
        prisma.$transaction((tx) => posting.postDocument(tx, { tenantId, doc })),
        prisma.$transaction((tx) => posting.postDocument(tx, { tenantId, doc })),
      ]);

      const ok = results.filter((r) => r.status === 'fulfilled');
      expect(ok.length).toBeGreaterThanOrEqual(1);
      expect(await prisma.journalEntry.count({ where: { tenantId } })).toBe(1);
    });
  });

  // ─── Reversal and re-posting ────────────────────────────────────────────

  describe('reversal', () => {
    it('nets the original to nothing, and keeps both in the books', async () => {
      const invoice = await makeInvoice();
      await prisma.$transaction((tx) =>
        posting.postDocument(tx, { tenantId, doc: salesInvoiceDoc(invoice) }),
      );

      await prisma.$transaction((tx) =>
        posting.reverseDocument(tx, {
          tenantId,
          sourceType: 'SALES_INVOICE',
          sourceId: invoice.id,
          date: DATE,
        }),
      );

      // Both entries are still there: nothing was deleted.
      expect(await prisma.journalEntry.count({ where: { tenantId } })).toBe(2);

      const tb = await reports.trialBalance(tenantId);
      expect(tb.ties).toBe(true);
      for (const row of tb.rows) {
        expect(row.debit).toBe(0);
        expect(row.credit).toBe(0);
      }
    });

    it('marks the original superseded, so the Day Book can show the correction', async () => {
      const invoice = await makeInvoice();
      const posted = await prisma.$transaction((tx) =>
        posting.postDocument(tx, { tenantId, doc: salesInvoiceDoc(invoice) }),
      );

      await prisma.$transaction((tx) =>
        posting.reverseDocument(tx, {
          tenantId,
          sourceType: 'SALES_INVOICE',
          sourceId: invoice.id,
          date: DATE,
        }),
      );

      const original = await prisma.journalEntry.findUnique({
        where: { id: posted.entryId },
      });
      expect(original!.supersededById).not.toBeNull();
      expect(original!.supersededAt).not.toBeNull();
    });

    it('reverses nothing when the document never posted', async () => {
      const result = await prisma.$transaction((tx) =>
        posting.reverseDocument(tx, {
          tenantId,
          sourceType: 'SALES_INVOICE',
          sourceId: 'never-posted',
          date: DATE,
        }),
      );
      expect(result).toBeNull();
    });
  });

  describe('re-posting a changed document', () => {
    it('reverses revision 1 and posts revision 2', async () => {
      const invoice = await makeInvoice();
      await prisma.$transaction((tx) =>
        posting.postDocument(tx, { tenantId, doc: salesInvoiceDoc(invoice) }),
      );

      // The bill is edited: 2000 + 360 = 2360.
      const changed = {
        ...salesInvoiceDoc(invoice),
        taxableValue: 2000,
        tax: { cgst: 180, sgst: 180, igst: 0, cess: 0 },
        total: 2360,
      };

      const result = await prisma.$transaction((tx) =>
        posting.repostDocument(tx, { tenantId, doc: changed }),
      );

      expect(result.revision).toBe(2);
      expect(result.reversedEntryId).not.toBeNull();

      // Three entries: the original, its reversal, and the new figures.
      expect(await prisma.journalEntry.count({ where: { tenantId } })).toBe(3);

      const tb = await reports.trialBalance(tenantId);
      expect(tb.ties).toBe(true);

      // The net effect is the new bill only.
      const sales = tb.rows.find((r) => r.ledger === 'SALES');
      expect(sales!.credit).toBe(2000);
    });

    it('does nothing when no figure the ledger cares about changed', async () => {
      const invoice = await makeInvoice();
      await prisma.$transaction((tx) =>
        posting.postDocument(tx, { tenantId, doc: salesInvoiceDoc(invoice) }),
      );

      // A notes-only edit. Reposting would put a reversal and an identical
      // re-posting in the Day Book on every save.
      const result = await prisma.$transaction((tx) =>
        posting.repostDocument(tx, {
          tenantId,
          doc: { ...salesInvoiceDoc(invoice), narration: 'different note' },
        }),
      );

      expect(result.unchanged).toBe(true);
      expect(await prisma.journalEntry.count({ where: { tenantId } })).toBe(1);
    });

    it('notices a split that moved between CGST+SGST and IGST at the same total', async () => {
      const invoice = await makeInvoice();
      await prisma.$transaction((tx) =>
        posting.postDocument(tx, { tenantId, doc: salesInvoiceDoc(invoice) }),
      );

      // Same grand total, now inter-state. The ledger must record this.
      const result = await prisma.$transaction((tx) =>
        posting.repostDocument(tx, {
          tenantId,
          doc: {
            ...salesInvoiceDoc(invoice),
            tax: { cgst: 0, sgst: 0, igst: 180, cess: 0 },
          },
        }),
      );

      expect(result.unchanged).toBeUndefined();
      expect(result.revision).toBe(2);

      const tb = await reports.trialBalance(tenantId);
      expect(tb.ties).toBe(true);
      expect(tb.rows.find((r) => r.ledger === 'OUTPUT_IGST')!.credit).toBe(180);
      expect(tb.rows.find((r) => r.ledger === 'OUTPUT_CGST')!.credit).toBe(0);
    });

    it('posts a first revision when the document had never posted', async () => {
      const invoice = await makeInvoice();
      const result = await prisma.$transaction((tx) =>
        posting.repostDocument(tx, { tenantId, doc: salesInvoiceDoc(invoice) }),
      );
      expect(result.revision).toBe(1);
      expect(result.reversedEntryId).toBeNull();
    });
  });

  // ─── Statements ─────────────────────────────────────────────────────────

  describe('statements read from journal_lines', () => {
    const scenario = async () => {
      const invoice = await makeInvoice({ invoiceNumber: 'INV-S1' });
      await prisma.$transaction((tx) =>
        posting.postDocument(tx, { tenantId, doc: salesInvoiceDoc(invoice) }),
      );

      const payment = await prisma.payment.create({
        data: {
          tenantId, customerId, invoiceId: invoice.id,
          amount: 500, date: DATE, method: 'CASH',
        },
      });

      await prisma.$transaction((tx) =>
        posting.postDocument(tx, {
          tenantId,
          doc: {
            sourceType: 'PAYMENT_RECEIVED',
            sourceId: payment.id,
            number: 'RV-S1',
            date: DATE,
            partyId: customerId,
            settled: 500,
            instrument: instrumentFor('CASH'),
          },
        }),
      );

      return { invoice, payment };
    };

    it('produces a Trial Balance that ties', async () => {
      await scenario();
      const tb = await reports.trialBalance(tenantId);

      expect(tb.ties).toBe(true);
      expect(tb.difference).toBe(0);
      expect(tb.totalDebit).toBe(tb.totalCredit);
    });

    it('shows the P&L the documents imply', async () => {
      await scenario();
      const pl = await reports.profitAndLoss(tenantId);

      expect(pl.totalIncome).toBe(1000);
      expect(pl.totalExpenses).toBe(0);
      expect(pl.netProfit).toBe(1000);
    });

    it('produces a Balance Sheet that balances', async () => {
      await scenario();
      const bs = await reports.balanceSheet(tenantId);

      expect(bs.balances).toBe(true);
      expect(bs.difference).toBe(0);

      // Cash 500 + Debtors 680 = 1180 of assets; GST 180 owed; profit 1000.
      expect(bs.totalAssets).toBe(1180);
      expect(bs.totalLiabilities).toBe(180);
      expect(bs.netProfit).toBe(1000);
    });

    it('agrees with the pure engine on the same entries', async () => {
      const invoice = await makeInvoice();
      await prisma.$transaction((tx) =>
        posting.postDocument(tx, { tenantId, doc: salesInvoiceDoc(invoice) }),
      );

      const fromDb = await reports.trialBalance(tenantId);
      const fromEngine = postDocument(salesInvoiceDoc(invoice));

      // The database's Trial Balance total is the entry's own total: a stored
      // statement and an in-memory one cannot drift, because they are the same
      // derivation over the same lines.
      expect(fromDb.totalDebit.toFixed(2)).toBe(
        toFixedString(fromEngine.totalDebit),
      );
    });

    it('gives a General Ledger with a running balance', async () => {
      await scenario();
      const gl = await reports.generalLedger(tenantId, 'DEBTORS');

      expect(gl).not.toBeNull();
      expect(gl!.rows).toHaveLength(2);
      expect(gl!.rows[0].debit).toBe(1180);
      expect(gl!.rows[1].credit).toBe(500);
      expect(gl!.closing).toBe(680);
      expect(gl!.closingNatural).toBe(680); // asset: debit is positive
    });

    it('lists debtor balances by party, which is what the control ledger owes', async () => {
      await scenario();
      const parties = await reports.partyBalances(tenantId, 'DEBTORS');

      expect(parties.rows).toHaveLength(1);
      expect(parties.rows[0].partyId).toBe(customerId);
      expect(parties.rows[0].name).toBe('Test Customer');
      expect(parties.rows[0].balance).toBe(680);
      expect(parties.total).toBe(680);
    });

    it('lists the Day Book newest first, with the voucher type', async () => {
      await scenario();
      const db = await reports.dayBook(tenantId);

      expect(db.total).toBe(2);
      expect(db.entries.map((e) => e.voucherType).sort()).toEqual([
        'RECEIPT',
        'SALES',
      ]);
      expect(db.entries[0].lines.length).toBeGreaterThan(0);
    });

    it('includes the last day of a to-dated period', async () => {
      await scenario();

      // The classic off-by-a-day: a statement "to 15 June" must include
      // everything posted on 15 June, not stop at midnight.
      const tb = await reports.trialBalance(tenantId, {
        from: new Date('2026-06-01T00:00:00.000Z'),
        to: new Date('2026-06-15T23:59:59.999Z'),
      });
      expect(tb.totalDebit).toBeGreaterThan(0);

      const empty = await reports.trialBalance(tenantId, {
        from: new Date('2026-06-01T00:00:00.000Z'),
        to: new Date('2026-06-14T23:59:59.999Z'),
      });
      expect(empty.totalDebit).toBe(0);
    });

    it('refuses a statement for a tenant that is not switched on', async () => {
      await prisma.tenant.update({
        where: { id: tenantId },
        data: { accountingEnabled: false },
      });

      await expect(reports.assertEnabled(tenantId)).rejects.toThrow(
        /not switched on/,
      );
    });
  });

  // ─── A full cycle ───────────────────────────────────────────────────────

  describe('invoice, receipt and credit note together', () => {
    it('leaves the books tied and the customer owing nothing', async () => {
      const invoice = await makeInvoice({ invoiceNumber: 'INV-CYCLE' });
      await prisma.$transaction((tx) =>
        posting.postDocument(tx, { tenantId, doc: salesInvoiceDoc(invoice) }),
      );

      // A full credit note against it: the pair must net to zero, which is the
      // case section 2.1 said the rounding bug used to break.
      const note = await prisma.creditNote.create({
        data: {
          tenantId, customerId, invoiceId: invoice.id,
          creditNoteNumber: 'CN-CYCLE', date: DATE, status: 'ISSUED',
          subTotal: 1000, taxAmount: 180, roundOff: 0, totalAmount: 1180,
          items: {
            create: [
              {
                name: 'Widget', qty: 1, price: 1000, taxRate: 18,
                taxAmount: 180, total: 1180, taxableValue: 1000,
                cgstRate: 9, cgstAmount: 90, sgstRate: 9, sgstAmount: 90,
              },
            ],
          },
        },
        include: { items: true },
      });

      await prisma.$transaction((tx) =>
        posting.postDocument(tx, { tenantId, doc: creditNoteDoc(note) }),
      );

      const tb = await reports.trialBalance(tenantId);
      expect(tb.ties).toBe(true);

      // The customer owes nothing: 1180 debited, 1180 credited.
      const parties = await reports.partyBalances(tenantId, 'DEBTORS');
      expect(parties.total).toBe(0);

      // Turnover stays auditable: Sales 1000 credit, Sales Return 1000 debit,
      // netting to zero income rather than erasing the sale.
      const pl = await reports.profitAndLoss(tenantId);
      expect(pl.totalIncome).toBe(0);

      const bs = await reports.balanceSheet(tenantId);
      expect(bs.balances).toBe(true);
    });
  });
});
