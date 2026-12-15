import { BadRequestException, Injectable } from '@nestjs/common';

import { PrismaService } from '../../database/prisma.service';

/**
 * What each part of the business earned and spent, and how that compares with
 * what it was expected to (roadmap Phase 3).
 */
@Injectable()
export class CostCentreReportsService {
  constructor(private prisma: PrismaService) {}

  /**
   * Income and expenditure per cost centre for a period.
   *
   * WHY ONLY P&L LEDGERS ARE COUNTED
   *
   * Every line of a tagged entry carries the centre's code, including the bank
   * or creditor side — that is deliberate, so each centre's slice of the
   * journal balances on its own. But adding all of them up gives zero by
   * construction, which is a true number and a useless one. What a manager
   * wants is what the centre *cost*, so this counts income and expense heads
   * and leaves the assets and liabilities out.
   */
  async performance(
    tenantId: string,
    period: { from?: string; to?: string } = {},
  ) {
    const from = period.from ? new Date(period.from) : undefined;
    const to = period.to ? new Date(period.to) : undefined;
    if (to) to.setHours(23, 59, 59, 999);

    const [centres, rows] = await Promise.all([
      this.prisma.costCentre.findMany({
        where: { tenantId, deletedAt: null },
        orderBy: { code: 'asc' },
      }),
      this.prisma.journalLine.groupBy({
        by: ['costCentre', 'ledgerCode'],
        where: {
          tenantId,
          costCentre: { not: null },
          ...(from || to
            ? { date: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } }
            : {}),
        },
        _sum: { debit: true, credit: true },
      }),
    ]);

    const ledgers = await this.prisma.ledger.findMany({
      where: { tenantId, deletedAt: null },
      select: { code: true, name: true, nature: true },
    });
    const natureOf = new Map(ledgers.map((l) => [l.code, l.nature]));
    const nameOf = new Map(ledgers.map((l) => [l.code, l.name]));

    const byCentre = new Map<string, any>();

    for (const row of rows) {
      const code = row.costCentre!;
      const nature = natureOf.get(row.ledgerCode);
      if (nature !== 'INCOME' && nature !== 'EXPENSE') continue;

      const entry = byCentre.get(code) ?? {
        code,
        income: 0,
        expense: 0,
        heads: [] as any[],
      };

      const debit = Number(row._sum.debit ?? 0);
      const credit = Number(row._sum.credit ?? 0);

      // An expense is a debit balance and income is a credit balance, so each
      // is taken in its own natural direction. Returns and corrections sit on
      // the other side and reduce the figure, which is right.
      const amount = nature === 'EXPENSE' ? debit - credit : credit - debit;

      if (nature === 'EXPENSE') entry.expense += amount;
      else entry.income += amount;

      entry.heads.push({
        ledgerCode: row.ledgerCode,
        name: nameOf.get(row.ledgerCode) ?? row.ledgerCode,
        nature,
        amount: Number(amount.toFixed(2)),
      });

      byCentre.set(code, entry);
    }

    const centreByCode = new Map(centres.map((c) => [c.code, c]));

    const result = [...byCentre.values()].map((e) => ({
      ...e,
      name: centreByCode.get(e.code)?.name ?? e.code,
      /**
       * A code with no centre behind it. Either a centre was retired and
       * deleted, or something wrote the column directly — and it is listed
       * rather than dropped, because quietly omitting it would make the
       * report disagree with the journal.
       */
      orphaned: !centreByCode.has(e.code),
      income: Number(e.income.toFixed(2)),
      expense: Number(e.expense.toFixed(2)),
      net: Number((e.income - e.expense).toFixed(2)),
      heads: e.heads.sort((a: any, b: any) => b.amount - a.amount),
    }));

    // Untagged activity, stated rather than hidden: a cost-centre report
    // showing 40,000 of costs when the P&L shows 180,000 is alarming until
    // you know the rest was simply never tagged.
    const untagged = await this.prisma.journalLine.aggregate({
      where: {
        tenantId,
        costCentre: null,
        ...(from || to
          ? { date: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } }
          : {}),
      },
      _count: { _all: true },
    });

    return {
      period: { from: from ?? null, to: to ?? null },
      centres: result.sort((a, b) => b.expense - a.expense),
      totalIncome: Number(result.reduce((t, c) => t + c.income, 0).toFixed(2)),
      totalExpense: Number(result.reduce((t, c) => t + c.expense, 0).toFixed(2)),
      untaggedLines: untagged._count._all,
      note:
        untagged._count._all > 0
          ? `${untagged._count._all} journal lines in this period carry no cost ` +
            'centre, so they appear in the P&L and not here. Tagging is ' +
            'optional; this is only a difference, not an error.'
          : 'Every line in this period is tagged to a centre.',
    };
  }

  /**
   * Budget against actual.
   *
   * A budget constrains nothing and posts nothing — it is a statement of
   * intent compared against the ledger. A system that refused an expense for
   * breaching a budget is a system where the overspend gets posted somewhere
   * else, which costs the ledger its accuracy to protect a number that was
   * always a guess.
   */
  async budgets(tenantId: string, asOn?: string) {
    const when = asOn ? new Date(asOn) : new Date();

    const budgets = await this.prisma.budget.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: [{ periodStart: 'desc' }],
      include: {
        ledger: { select: { code: true, name: true } },
        costCentre: { select: { code: true, name: true } },
      },
    });

    if (budgets.length === 0) {
      return {
        rows: [],
        note:
          'No budgets set. A budget is per period — "Rent: 50,000 a month from ' +
          'April" — so it is set against a date range rather than on the head ' +
          'itself.',
      };
    }

    const rows = await Promise.all(
      budgets.map(async (b) => {
        const actual = await this.prisma.journalLine.aggregate({
          where: {
            tenantId,
            date: { gte: b.periodStart, lte: b.periodEnd },
            ...(b.ledger ? { ledgerCode: b.ledger.code } : {}),
            ...(b.costCentre ? { costCentre: b.costCentre.code } : {}),
          },
          _sum: { debit: true, credit: true },
        });

        const spent =
          Number(actual._sum.debit ?? 0) - Number(actual._sum.credit ?? 0);
        const budgeted = Number(b.amount);

        // Elapsed share of the period, so an overspend halfway through a year
        // is not reported as if the year were over. This is the figure that
        // makes a budget report actionable rather than merely accurate.
        const total = b.periodEnd.getTime() - b.periodStart.getTime();
        const gone = Math.min(
          Math.max(when.getTime() - b.periodStart.getTime(), 0),
          total,
        );
        const elapsed = total > 0 ? gone / total : 1;

        return {
          id: b.id,
          head: b.ledger?.name ?? b.costCentre?.name ?? '—',
          kind: b.ledger ? 'LEDGER' : 'COST_CENTRE',
          code: b.ledger?.code ?? b.costCentre?.code ?? null,
          periodStart: b.periodStart,
          periodEnd: b.periodEnd,
          budgeted,
          spent: Number(spent.toFixed(2)),
          remaining: Number((budgeted - spent).toFixed(2)),
          usedPct: budgeted > 0 ? Number(((spent / budgeted) * 100).toFixed(1)) : null,
          elapsedPct: Number((elapsed * 100).toFixed(1)),
          /**
           * Over budget for how far through the period we are — not simply
           * over budget. Spending 60% of a yearly budget in January is the
           * thing worth flagging, and flagging it only in December is too
           * late to act on.
           */
          aheadOfPace:
            budgeted > 0 && elapsed > 0 && spent / budgeted > elapsed + 0.1,
          overspent: budgeted > 0 && spent > budgeted,
        };
      }),
    );

    return {
      asOn: when,
      rows,
      note:
        'A budget never blocks a posting. It is compared against the ledger, ' +
        'not enforced on it.',
    };
  }

  async createBudget(tenantId: string, dto: any, userId?: string | null) {
    const amount = Number(dto?.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException('A budget needs an amount above zero.');
    }

    // Exactly one head, never both. A budget that was for Rent *and* for
    // Marketing would be counted twice by any roll-up that walked either
    // dimension, and the two totals would silently disagree.
    const hasLedger = Boolean(dto?.ledgerId);
    const hasCentre = Boolean(dto?.costCentreId);
    if (hasLedger === hasCentre) {
      throw new BadRequestException(
        'A budget is for one head: either a ledger or a cost centre, not ' +
          'both and not neither.',
      );
    }

    const periodStart = new Date(dto?.periodStart);
    const periodEnd = new Date(dto?.periodEnd);
    if (Number.isNaN(periodStart.getTime()) || Number.isNaN(periodEnd.getTime())) {
      throw new BadRequestException('A budget needs a period it applies to.');
    }
    if (periodEnd.getTime() < periodStart.getTime()) {
      throw new BadRequestException('That budget period ends before it starts.');
    }
    periodEnd.setHours(23, 59, 59, 999);

    if (hasLedger) {
      const ledger = await this.prisma.ledger.findFirst({
        where: { id: dto.ledgerId, tenantId, deletedAt: null },
        select: { id: true },
      });
      if (!ledger) throw new BadRequestException('That ledger does not exist.');
    } else {
      const centre = await this.prisma.costCentre.findFirst({
        where: { id: dto.costCentreId, tenantId, deletedAt: null },
        select: { id: true },
      });
      if (!centre) {
        throw new BadRequestException('That cost centre does not exist.');
      }
    }

    // Overlapping budgets for the same head are refused: two live figures for
    // one head in one month means the budget report has to pick, and whichever
    // it picks is wrong half the time.
    const clash = await this.prisma.budget.findFirst({
      where: {
        tenantId,
        deletedAt: null,
        ...(hasLedger
          ? { ledgerId: dto.ledgerId }
          : { costCentreId: dto.costCentreId }),
        periodStart: { lte: periodEnd },
        periodEnd: { gte: periodStart },
      },
      select: { periodStart: true, periodEnd: true },
    });
    if (clash) {
      throw new BadRequestException(
        'There is already a budget for that head covering ' +
          `${clash.periodStart.toISOString().slice(0, 10)} to ` +
          `${clash.periodEnd.toISOString().slice(0, 10)}. Change that one ` +
          'rather than adding a second, or the report cannot tell which applies.',
      );
    }

    return this.prisma.budget.create({
      data: {
        tenantId,
        ledgerId: dto?.ledgerId || null,
        costCentreId: dto?.costCentreId || null,
        periodStart,
        periodEnd,
        amount,
        notes: String(dto?.notes ?? '').trim() || null,
        createdById: userId ?? null,
      },
    });
  }
}
