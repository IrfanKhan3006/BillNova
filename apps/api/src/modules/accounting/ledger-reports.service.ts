import { ForbiddenException, Injectable } from '@nestjs/common';
import {
  type JournalEntry,
  type JournalLine,
  type Ledger as EngineLedger,
  balanceSheet,
  ledgerBalances,
  profitAndLoss,
  subtract,
  sum,
  toAmount,
  toNumber,
  trialBalance,
} from '@billnova/billing-engine';

import { PrismaService } from '../../database/prisma.service';
import { ChartOfAccountsService } from './chart-of-accounts.service';

/**
 * The financial statements: Day Book, General Ledger, Trial Balance, P&L and
 * Balance Sheet.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * THE BOUNDARY. Everything in this file reads `journal_lines` and nothing
 * else. There is no code path from here to `invoices`, `payments` or
 * `invoice_items`, by construction.
 *
 * `reports.service.ts` does the opposite -- it aggregates documents with
 * `findMany` and sums them in JS -- and that is correct for a sales report and
 * structurally incapable of producing a Trial Balance (roadmap section 2.4).
 * The two coexist. The boundary is explicit so that nobody "improves" a
 * statement by querying invoices, which would make the statement disagree with
 * the ledger it is supposed to summarise.
 * ──────────────────────────────────────────────────────────────────────────
 *
 * The arithmetic is not done here either. The derivations live in
 * `billing-engine/src/statements.ts`, pure and exercised by the golden-ledger
 * fixture, and this class loads rows and hands them over. That is why a Trial
 * Balance from the database and one from the fixture cannot drift: they are
 * the same function.
 *
 * Performance note. The statements load the period's journal lines and sum
 * them in the engine rather than in SQL. At 30 invoices a month that is a few
 * hundred rows, and reusing the tested derivation is worth far more than the
 * query. The seam for monthly per-ledger balance snapshots is `ledgerRows`
 * below -- it is the only function that reads lines, so it is the only one
 * that would change. Roadmap section 6 says design the seam, do not build it.
 */

export interface PeriodFilter {
  from?: Date | null;
  to?: Date | null;
}

@Injectable()
export class LedgerReportsService {
  constructor(
    private prisma: PrismaService,
    private chart: ChartOfAccountsService,
  ) {}

  /**
   * Refuses a statement for a tenant that has not been switched on.
   *
   * The chart of accounts has not been CA-reviewed (roadmap R6), so a tenant
   * sees no statement derived from it until someone enables them. Posting is
   * not gated this way -- the ledger builds for everyone.
   */
  async assertEnabled(tenantId: string): Promise<void> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { accountingEnabled: true },
    });

    if (!tenant?.accountingEnabled) {
      throw new ForbiddenException(
        'Accounting is not switched on for this business yet.',
      );
    }
  }

  /**
   * The period's journal lines.
   *
   * Reversals are included, not filtered out. A reversal and the entry it
   * reverses net to zero, so including both is what makes the statement show
   * the current position *and* keeps the history visible in the Day Book.
   * Filtering superseded entries out instead would give the same totals and
   * lose the audit trail, and it would be wrong at a period boundary -- a
   * correction raised in May against an April bill belongs in May.
   */
  private async ledgerRows(tenantId: string, period: PeriodFilter = {}) {
    return this.prisma.journalLine.findMany({
      where: {
        tenantId,
        ...(period.from || period.to
          ? {
              date: {
                ...(period.from ? { gte: period.from } : {}),
                ...(period.to ? { lte: period.to } : {}),
              },
            }
          : {}),
      },
      orderBy: [{ date: 'asc' }, { sortOrder: 'asc' }],
      select: {
        ledgerCode: true,
        debit: true,
        credit: true,
        partyId: true,
        costCentre: true,
        narration: true,
      },
    });
  }

  /**
   * The period's lines as one synthetic entry, which is the shape the pure
   * statement functions take.
   *
   * They only ever flatten `entries` into lines, so a single entry carrying
   * every line gives identical results to the real entries and avoids loading
   * the entry rows. The totals on this object are real sums rather than
   * placeholders, so it is a valid `JournalEntry` and not a half-built one.
   */
  private async asEntries(
    tenantId: string,
    period: PeriodFilter,
  ): Promise<{ entries: JournalEntry[]; ledgers: EngineLedger[] }> {
    const [rows, ledgers] = await Promise.all([
      this.ledgerRows(tenantId, period),
      this.chart.engineLedgers(tenantId),
    ]);

    const lines: JournalLine[] = rows.map((r) => ({
      ledger: r.ledgerCode,
      debit: toAmount(r.debit),
      credit: toAmount(r.credit),
      ...(r.partyId ? { partyId: r.partyId } : {}),
      ...(r.costCentre ? { costCentre: r.costCentre } : {}),
      ...(r.narration ? { narration: r.narration } : {}),
    }));

    const totalDebit = sum(...lines.map((l) => l.debit));
    const totalCredit = sum(...lines.map((l) => l.credit));

    const entries: JournalEntry[] = lines.length
      ? [
          {
            voucher: {
              type: 'JOURNAL',
              number: 'PERIOD',
              date: period.to ?? new Date(),
            },
            sourceType: 'MANUAL',
            sourceId: `period:${tenantId}`,
            revision: 1,
            lines,
            totalDebit,
            totalCredit,
          },
        ]
      : [];

    return { entries, ledgers };
  }

  /**
   * Trial Balance.
   *
   * `ties` is the number a CA checks first, and it is an exact Decimal
   * comparison with no epsilon. It can only be false if a journal line was
   * written outside `PostingService`, which no code path does.
   */
  async trialBalance(tenantId: string, period: PeriodFilter = {}) {
    const { entries, ledgers } = await this.asEntries(tenantId, period);
    const tb = trialBalance(entries, ledgers);

    return {
      period,
      rows: tb.rows.map((r) => ({
        ledger: r.ledger,
        name: r.name,
        nature: r.nature,
        debit: toNumber(r.debit),
        credit: toNumber(r.credit),
      })),
      totalDebit: toNumber(tb.totalDebit),
      totalCredit: toNumber(tb.totalCredit),
      difference: toNumber(tb.difference),
      ties: tb.ties,
    };
  }

  async profitAndLoss(tenantId: string, period: PeriodFilter = {}) {
    const { entries, ledgers } = await this.asEntries(tenantId, period);
    const pl = profitAndLoss(entries, ledgers);

    const lines = (xs: typeof pl.income) =>
      xs.map((l) => ({
        ledger: l.ledger,
        name: l.name,
        amount: toNumber(l.amount),
      }));

    return {
      period,
      income: lines(pl.income),
      expenses: lines(pl.expenses),
      totalIncome: toNumber(pl.totalIncome),
      totalExpenses: toNumber(pl.totalExpenses),
      netProfit: toNumber(pl.netProfit),
      closingStock: await this.closingStockState(tenantId, period),
    };
  }

  /**
   * Whether this P&L carries closing stock, and if not, why it matters
   * (roadmap R9).
   *
   * The warning the statement has shown since Phase 1 -- "closing stock is not
   * included yet" -- was true of every tenant, because nothing could post it.
   * Now that something can, the warning has to answer a narrower question:
   * *does the period being read end on a date that has been closed?*
   *
   * THE CASE THIS EXISTS TO HANDLE. A closing entry is dated the period end
   * and its reversal the next day, so any span containing both nets to nil --
   * correctly, because stock carried out of one period is carried into the
   * next. Read the year 2026-27 after closing only at 31 December and the two
   * cancel, the purchases stand undiminished, and the statement looks exactly
   * as it did before the feature existed. Nothing is wrong, and a user has no
   * way to know that from the figures. So the statement says which it is:
   * closed to this date, closed to an earlier one, or not closed at all.
   */
  private async closingStockState(tenantId: string, period: PeriodFilter) {
    const closings = await this.prisma.stockClosing.findMany({
      where: { tenantId, deletedAt: null, postedAt: { not: null } },
      orderBy: { asOn: 'desc' },
      select: { id: true, asOn: true, amount: true, method: true },
    });

    const to = period.to ? new Date(period.to) : null;
    const day = (d: Date) => d.toISOString().slice(0, 10);

    // A closing counts as "this period's" when it falls on the last day the
    // statement covers. One a day earlier is not the same thing: the stock
    // bought in between is still expensed in full.
    const atPeriodEnd = to
      ? (closings.find((c) => day(c.asOn) === day(to)) ?? null)
      : null;

    const latest = closings[0] ?? null;

    return {
      posted: closings.length > 0,
      atPeriodEnd: atPeriodEnd
        ? { asOn: atPeriodEnd.asOn, amount: Number(atPeriodEnd.amount), method: atPeriodEnd.method }
        : null,
      latest: latest
        ? { asOn: latest.asOn, amount: Number(latest.amount) }
        : null,
      /** True when this statement's figures include no closing stock at all. */
      openEnded: !to,
    };
  }

  async balanceSheet(tenantId: string, period: PeriodFilter = {}) {
    const { entries, ledgers } = await this.asEntries(tenantId, period);
    const bs = balanceSheet(entries, ledgers);

    const lines = (xs: typeof bs.assets) =>
      xs.map((l) => ({
        ledger: l.ledger,
        name: l.name,
        amount: toNumber(l.amount),
      }));

    return {
      period,
      assets: lines(bs.assets),
      liabilities: lines(bs.liabilities),
      equity: lines(bs.equity),
      totalAssets: toNumber(bs.totalAssets),
      totalLiabilities: toNumber(bs.totalLiabilities),
      totalEquity: toNumber(bs.totalEquity),
      // The period's profit is not yet in a ledger -- it is transferred to
      // capital only at close -- so it has to appear on the funds side or the
      // sheet cannot balance. This is the accounting identity, asserted.
      netProfit: toNumber(bs.netProfit),
      difference: toNumber(bs.difference),
      balances: bs.balances,
    };
  }

  /**
   * The Day Book: every voucher in the period, newest first.
   *
   * Shows reversals as reversals rather than hiding them, which is the whole
   * point of correcting by reversal instead of by edit.
   */
  async dayBook(
    tenantId: string,
    period: PeriodFilter = {},
    options: { type?: string; limit?: number; offset?: number } = {},
  ) {
    const where: any = {
      tenantId,
      ...(period.from || period.to
        ? {
            date: {
              ...(period.from ? { gte: period.from } : {}),
              ...(period.to ? { lte: period.to } : {}),
            },
          }
        : {}),
      ...(options.type ? { voucher: { type: options.type } } : {}),
    };

    const [total, rows] = await Promise.all([
      this.prisma.journalEntry.count({ where }),
      this.prisma.journalEntry.findMany({
        where,
        orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
        take: Math.min(options.limit ?? 100, 500),
        skip: options.offset ?? 0,
        include: {
          voucher: {
            select: { type: true, number: true, narration: true, isManual: true },
          },
          lines: {
            orderBy: { sortOrder: 'asc' },
            select: {
              ledgerCode: true,
              debit: true,
              credit: true,
              partyId: true,
              narration: true,
              ledger: { select: { name: true } },
            },
          },
        },
      }),
    ]);

    return {
      total,
      entries: rows.map((e) => ({
        id: e.id,
        date: e.date,
        voucherType: e.voucher.type,
        voucherNumber: e.voucher.number,
        narration: e.voucher.narration,
        isManual: e.voucher.isManual,
        isReversal: e.isReversal,
        superseded: e.supersededById !== null,
        revision: e.revision,
        sourceType: e.sourceType,
        sourceId: e.sourceId,
        totalDebit: toNumber(toAmount(e.totalDebit)),
        totalCredit: toNumber(toAmount(e.totalCredit)),
        lines: e.lines.map((l) => ({
          ledger: l.ledgerCode,
          name: l.ledger.name,
          debit: toNumber(toAmount(l.debit)),
          credit: toNumber(toAmount(l.credit)),
          partyId: l.partyId,
          narration: l.narration,
        })),
      })),
    };
  }

  /**
   * General Ledger for one account: a running balance, oldest first.
   *
   * The opening figure is the net of everything before `from`, computed from
   * the same lines rather than stored, so it cannot disagree with the
   * movements below it.
   */
  async generalLedger(
    tenantId: string,
    ledgerCode: string,
    period: PeriodFilter = {},
  ) {
    const ledger = await this.prisma.ledger.findFirst({
      where: { tenantId, code: ledgerCode, deletedAt: null },
      select: { id: true, code: true, name: true, nature: true },
    });

    if (!ledger) {
      return null;
    }

    const [before, within] = await Promise.all([
      period.from
        ? this.prisma.journalLine.aggregate({
            where: { tenantId, ledgerId: ledger.id, date: { lt: period.from } },
            _sum: { debit: true, credit: true },
          })
        : Promise.resolve({ _sum: { debit: null, credit: null } }),
      this.prisma.journalLine.findMany({
        where: {
          tenantId,
          ledgerId: ledger.id,
          ...(period.from || period.to
            ? {
                date: {
                  ...(period.from ? { gte: period.from } : {}),
                  ...(period.to ? { lte: period.to } : {}),
                },
              }
            : {}),
        },
        orderBy: [{ date: 'asc' }, { sortOrder: 'asc' }],
        include: {
          entry: {
            select: {
              sourceType: true,
              sourceId: true,
              isReversal: true,
              voucher: { select: { type: true, number: true } },
            },
          },
        },
      }),
    ]);

    // Debit-positive throughout, then presented on the ledger's natural side.
    let running = subtract(
      toAmount(before._sum.debit ?? 0),
      toAmount(before._sum.credit ?? 0),
    );

    const opening = running;

    const rows = within.map((l) => {
      running = subtract(
        sum(running, toAmount(l.debit)),
        toAmount(l.credit),
      );

      return {
        id: l.id,
        date: l.date,
        voucherType: l.entry.voucher.type,
        voucherNumber: l.entry.voucher.number,
        sourceType: l.entry.sourceType,
        sourceId: l.entry.sourceId,
        isReversal: l.entry.isReversal,
        partyId: l.partyId,
        narration: l.narration,
        debit: toNumber(toAmount(l.debit)),
        credit: toNumber(toAmount(l.credit)),
        /** Running net, debit-positive. */
        balance: toNumber(running),
      };
    });

    const naturalSign =
      ledger.nature === 'ASSET' || ledger.nature === 'EXPENSE' ? 1 : -1;

    return {
      ledger: {
        code: ledger.code,
        name: ledger.name,
        nature: ledger.nature,
      },
      period,
      opening: toNumber(opening),
      openingNatural: toNumber(opening) * naturalSign,
      rows,
      closing: toNumber(running),
      closingNatural: toNumber(running) * naturalSign,
      totalDebit: toNumber(sum(...within.map((l) => toAmount(l.debit)))),
      totalCredit: toNumber(sum(...within.map((l) => toAmount(l.credit)))),
    };
  }

  /**
   * Debtor and creditor balances by party -- the report the control-ledger
   * design has to be able to produce, since there is no ledger per customer.
   *
   * This is the answer to roadmap Q4: ageing and party statements come from
   * grouping on `partyId`, and `journal_lines_tenantId_partyId_idx` exists for
   * exactly this query.
   */
  async partyBalances(
    tenantId: string,
    which: 'DEBTORS' | 'CREDITORS',
    period: PeriodFilter = {},
  ) {
    const map = await this.chart.postingMap(tenantId);
    const ledgerCode = which === 'DEBTORS' ? map.debtors : map.creditors;

    const grouped = await this.prisma.journalLine.groupBy({
      by: ['partyId'],
      where: {
        tenantId,
        ledgerCode,
        ...(period.to ? { date: { lte: period.to } } : {}),
      },
      _sum: { debit: true, credit: true },
    });

    const partyIds = grouped
      .map((g) => g.partyId)
      .filter((id): id is string => Boolean(id));

    // Names come from the party tables, which is a read of customer/vendor
    // rather than of a document, so the ledger boundary above still holds: no
    // figure on this report comes from an invoice.
    const [customers, vendors] = await Promise.all([
      which === 'DEBTORS'
        ? this.prisma.customer.findMany({
            where: { tenantId, id: { in: partyIds } },
            select: { id: true, name: true, phone: true },
          })
        : Promise.resolve([]),
      which === 'CREDITORS'
        ? this.prisma.vendor.findMany({
            where: { tenantId, id: { in: partyIds } },
            select: { id: true, name: true, phone: true },
          })
        : Promise.resolve([]),
    ]);

    const names = new Map<string, { name: string; phone: string | null }>(
      [...customers, ...vendors].map((p: any) => [
        p.id,
        { name: p.name, phone: p.phone ?? null },
      ]),
    );

    const sign = which === 'DEBTORS' ? 1 : -1;

    const rows = grouped
      .map((g) => {
        const net = subtract(
          toAmount(g._sum.debit ?? 0),
          toAmount(g._sum.credit ?? 0),
        );
        const party = g.partyId ? names.get(g.partyId) : undefined;

        return {
          partyId: g.partyId,
          name: party?.name ?? '(unattributed)',
          phone: party?.phone ?? null,
          debit: toNumber(toAmount(g._sum.debit ?? 0)),
          credit: toNumber(toAmount(g._sum.credit ?? 0)),
          /** Positive means this party owes (debtors) or is owed (creditors). */
          balance: toNumber(net) * sign,
        };
      })
      .filter((r) => r.balance !== 0)
      .sort((a, b) => b.balance - a.balance);

    return {
      ledger: ledgerCode,
      period,
      rows,
      total: rows.reduce((acc, r) => acc + r.balance, 0),
    };
  }

  /**
   * Every ledger's net movement, for a dashboard tile or a reconciliation.
   */
  async balances(tenantId: string, period: PeriodFilter = {}) {
    const { entries, ledgers } = await this.asEntries(tenantId, period);

    return ledgerBalances(entries, ledgers).map((b) => ({
      ledger: b.ledger,
      name: b.name,
      nature: b.nature,
      debit: toNumber(b.debit),
      credit: toNumber(b.credit),
      net: toNumber(b.net),
    }));
  }
}
