import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  endOfUtcDay,
  indianFiscalYearBounds,
  startOfUtcDay,
  valueStock,
  toAmount,
  toQuantity,
} from '@billnova/billing-engine';

import { PrismaService } from '../../database/prisma.service';
import { PostingService } from '../accounting/posting.service';

/**
 * Closing stock (roadmap R9) — the entry that stops a trader's P&L lying.
 *
 * THE DEFECT. Purchases are expensed the moment goods are received, and
 * nothing has ever been posted to Stock-in-Hand. A trader who buys 6,40,000
 * of goods and still holds 1,32,440 on 31 March is charged the whole 6,40,000
 * to the year, so the P&L understates profit by the value of everything still
 * on the shelf — and on a tenant that buys in bulk near year end it reports an
 * outright loss the business did not make. Every figure ties; a practising CA
 * rejects it on sight, because goods bought and not sold are an asset.
 *
 * PERIODIC, NOT PERPETUAL. One entry at period end rather than a posting on
 * every stock movement. It is what every Tally SMB does and what a CA expects
 * to find, and it means shrinkage and write-offs need no posting of their own:
 * the closing figure is simply lower, and the difference falls into cost of
 * goods sold where it belongs. The price of that choice is real and worth
 * stating — a 50,000 write-off is buried in cost of goods rather than shown on
 * its own line, which for a material amount is something a tenant may
 * eventually want broken out.
 *
 * NOTHING POSTS WITHOUT A HUMAN. `preview` computes; only `post` writes. A
 * closing-stock figure is a number the proprietor signs their name to, it
 * moves profit by lakhs, and it is the first thing an auditor questions. An
 * amount that appeared in the signed accounts because a cron job ran is the
 * worst possible answer to "where did this come from". It is also why the row
 * keeps the valuation, the method and any physical count that overrode it.
 */
@Injectable()
export class StockClosingService {
  constructor(
    private prisma: PrismaService,
    private posting: PostingService,
  ) {}

  /** The stock ledger's own figure as at a date, at cost. */
  private async valueAsOn(
    tenantId: string,
    asOn: Date,
    method: 'FIFO' | 'WEIGHTED_AVERAGE',
  ) {
    const [products, movements] = await Promise.all([
      this.prisma.product.findMany({
        where: { tenantId, deletedAt: null, isService: false },
        select: { id: true, name: true, unit: true },
      }),
      this.prisma.stockMovement.findMany({
        // To the END of the day, not its midnight. A closing as at 15
        // December that excluded 15 December's own purchases understated
        // stock by a day's buying and overstated the period's cost by the
        // same -- and it is invisible, because every figure still ties.
        where: { tenantId, date: { lte: endOfUtcDay(asOn) } },
        orderBy: { date: 'asc' },
      }),
    ]);

    const byProduct = new Map<string, any[]>();
    for (const m of movements) {
      const list = byProduct.get(m.productId) ?? [];
      list.push({
        quantity: toQuantity(m.quantity),
        rate: toAmount(m.rate),
        date: m.date,
        type: m.type,
      });
      byProduct.set(m.productId, list);
    }

    const rows = products
      .map((p) => {
        const v = valueStock(byProduct.get(p.id) ?? [], method);
        return {
          productId: p.id,
          product: p.name,
          unit: p.unit,
          quantity: Number(v.quantity),
          value: Number(v.value),
        };
      })
      .filter((r) => r.quantity !== 0 || r.value !== 0);

    return {
      rows,
      total: Number(rows.reduce((t, r) => t + r.value, 0).toFixed(2)),
    };
  }

  /**
   * What would be posted, and what the books look like now.
   *
   * Deliberately returns the current `PURCHASES` balance beside the figure:
   * the user is about to change their reported profit by a large number, and
   * the only way to judge whether it is plausible is to see it next to what it
   * is correcting.
   */
  async preview(
    tenantId: string,
    options: { asOn?: string; method?: 'FIFO' | 'WEIGHTED_AVERAGE' } = {},
  ) {
    const method =
      options.method === 'WEIGHTED_AVERAGE' ? 'WEIGHTED_AVERAGE' : 'FIFO';
    const { asOn, periodStart, fiscalYear } = this.resolvePeriod(options.asOn);

    const [valuation, existing, purchases] = await Promise.all([
      this.valueAsOn(tenantId, asOn, method),
      this.prisma.stockClosing.findFirst({
        where: { tenantId, asOn, deletedAt: null },
      }),
      this.purchasesInPeriod(tenantId, periodStart, asOn),
    ]);

    return {
      asOn,
      periodStart,
      fiscalYear,
      method,
      valuation: valuation.total,
      products: valuation.rows,
      purchasesInPeriod: purchases,
      alreadyPosted: existing
        ? {
            id: existing.id,
            amount: Number(existing.amount),
            method: existing.method,
            postedAt: existing.postedAt,
          }
        : null,
      entry: [
        { ledger: 'STOCK_IN_HAND', side: 'DEBIT', amount: valuation.total },
        { ledger: 'CLOSING_STOCK', side: 'CREDIT', amount: valuation.total },
      ],
      note:
        'Valued at cost. Posting this debits Stock-in-Hand on the Balance ' +
        'Sheet and credits Closing Stock on the Trading Account, which ' +
        'raises reported profit by the same amount. It is reversed as ' +
        'Opening Stock on the first day of the next period, because goods ' +
        'unsold at the period end are a cost of the period that sells them.',
    };
  }

  /** The period a given as-on date closes. */
  private resolvePeriod(asOnInput?: string) {
    const when = asOnInput ? new Date(asOnInput) : new Date();
    if (Number.isNaN(when.getTime())) {
      throw new BadRequestException('That is not a date.');
    }

    const asOn = startOfUtcDay(when);
    const fy = indianFiscalYearBounds(asOn);

    return {
      asOn,
      // The fiscal year's start, unless the closing is mid-year — a tenant
      // closing a month still gets a period that begins where the year does,
      // because that is the span the purchases figure has to cover for the
      // comparison beside it to mean anything.
      periodStart: fy.startDate,
      fiscalYear: fy.name,
    };
  }

  private async purchasesInPeriod(tenantId: string, from: Date, to: Date) {
    const agg = await this.prisma.journalLine.aggregate({
      where: {
        tenantId,
        ledgerCode: 'PURCHASES',
        date: { gte: from, lte: to },
      },
      _sum: { debit: true, credit: true },
    });
    return Number(
      (Number(agg._sum.debit ?? 0) - Number(agg._sum.credit ?? 0)).toFixed(2),
    );
  }

  async list(tenantId: string) {
    const rows = await this.prisma.stockClosing.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { asOn: 'desc' },
    });

    return rows.map((r) => ({
      ...r,
      valuation: Number(r.valuation),
      amount: Number(r.amount),
      /** Set when a physical count overrode the ledger. */
      difference: Number((Number(r.amount) - Number(r.valuation)).toFixed(2)),
      openingPosted: Boolean(r.openingEntryId),
    }));
  }

  /**
   * Posts the period's closing stock, and the opening entry that reverses it.
   *
   * Both go in one transaction. Posting the closing without the opening would
   * leave the stock asset standing for ever and understate the next period's
   * cost of goods by the same amount — the mirror of the defect this fixes,
   * and harder to spot because the first period would look right.
   */
  async post(
    tenantId: string,
    userId: string | null,
    dto: {
      asOn?: string;
      method?: 'FIFO' | 'WEIGHTED_AVERAGE';
      amount?: number;
      countedReason?: string;
      narration?: string;
    },
  ) {
    const method = dto.method === 'WEIGHTED_AVERAGE' ? 'WEIGHTED_AVERAGE' : 'FIFO';
    const { asOn, periodStart, fiscalYear } = this.resolvePeriod(dto.asOn);

    const existing = await this.prisma.stockClosing.findFirst({
      where: { tenantId, asOn, deletedAt: null },
    });
    if (existing) {
      throw new BadRequestException(
        `Closing stock for ${asOn.toISOString().slice(0, 10)} is already ` +
          `posted at ${Number(existing.amount).toFixed(2)}. Withdraw that ` +
          `one first if the figure was wrong — posting a second would put ` +
          `the stock in the books twice.`,
      );
    }

    // A PERIOD THAT HAS NOT ENDED CANNOT BE CLOSED
    //
    // Dev let a closing be posted as at 31 March 2027 in December 2026, and
    // it produced a plausible-looking set of accounts for a year that has
    // three months left to run. Worse, it is self-destroying: every purchase
    // made between now and March would be charged to the period in full while
    // the closing figure beside it stayed frozen at today's stock, so the
    // statement would drift further from the truth every day and never say so.
    if (startOfUtcDay(asOn).getTime() > startOfUtcDay(new Date()).getTime()) {
      throw new BadRequestException(
        `${asOn.toISOString().slice(0, 10)} has not happened yet. Closing ` +
          `stock is what you hold at the end of a period, so it can only be ` +
          `posted once that period has ended.`,
      );
    }

    const valuation = await this.valueAsOn(tenantId, asOn, method);

    // A physical count that disagrees with the ledger is allowed and is the
    // normal case in a real business. What is not allowed is an unexplained
    // one: this is the easiest line in a small trader's accounts to dress up
    // a year's profit with, so the difference has to be written down.
    const amount =
      dto.amount !== undefined && dto.amount !== null
        ? Number(dto.amount)
        : valuation.total;

    if (!Number.isFinite(amount) || amount < 0) {
      throw new BadRequestException(
        'Closing stock cannot be negative. Stock you do not have is not a ' +
          'negative asset — it is a stock ledger that needs correcting first.',
      );
    }

    const overridden = Math.abs(amount - valuation.total) >= 0.01;
    if (overridden && !dto.countedReason?.trim()) {
      throw new BadRequestException(
        `The figure you are posting (${amount.toFixed(2)}) differs from what ` +
          `the stock ledger values the stock at (${valuation.total.toFixed(2)}). ` +
          `That is allowed — a physical count is better evidence than a ` +
          `ledger — but it needs a reason recorded, because closing stock is ` +
          `the first figure an auditor questions.`,
      );
    }

    if (amount === 0) {
      throw new BadRequestException(
        'There is no stock to bring onto the books, so there is nothing to ' +
          'post. A tenant holding no stock at the period end has no closing ' +
          'stock entry to make.',
      );
    }

    const openingDate = new Date(asOn.getTime() + 24 * 60 * 60 * 1000);

    return this.prisma.$transaction(async (tx) => {
      const row = await tx.stockClosing.create({
        data: {
          tenantId,
          periodStart,
          asOn,
          valuation: valuation.total,
          method,
          amount,
          countedReason: overridden ? dto.countedReason!.trim() : null,
          narration: dto.narration?.trim() || null,
          createdById: userId,
        },
      });

      const closing = await this.posting.postDocument(tx, {
        tenantId,
        createdById: userId,
        doc: {
          sourceType: 'CLOSING_STOCK',
          sourceId: row.id,
          number: `CS-${asOn.toISOString().slice(0, 10)}`,
          date: asOn,
          total: amount,
          narration:
            dto.narration?.trim() ||
            `Closing stock as at ${asOn.toISOString().slice(0, 10)}, at cost (${method})`,
        },
      });

      const opening = await this.posting.postDocument(tx, {
        tenantId,
        createdById: userId,
        doc: {
          sourceType: 'OPENING_STOCK',
          sourceId: row.id,
          number: `OS-${openingDate.toISOString().slice(0, 10)}`,
          date: openingDate,
          total: amount,
          narration: `Opening stock brought forward from ${fiscalYear}`,
        },
      });

      const saved = await tx.stockClosing.update({
        where: { id: row.id },
        data: {
          closingEntryId: closing.entryId ?? null,
          openingEntryId: opening.entryId ?? null,
          postedAt: new Date(),
        },
      });

      return {
        ...saved,
        valuation: Number(saved.valuation),
        amount: Number(saved.amount),
        effect:
          `Stock-in-Hand now shows ${amount.toFixed(2)} on the Balance Sheet ` +
          `as at ${asOn.toISOString().slice(0, 10)}, and reported profit for ` +
          `the period is higher by the same amount. The reversal is dated ` +
          `${openingDate.toISOString().slice(0, 10)}, so the next period ` +
          `carries the cost.`,
      };
    });
  }

  /**
   * Withdraws a closing, reversing both entries.
   *
   * Reversal and not deletion, as everywhere else in these books: a Trial
   * Balance printed last week has to keep reproducing, and a closing-stock
   * figure that vanished without trace is precisely what an auditor is
   * looking for when they ask about this line.
   */
  async remove(tenantId: string, id: string, userId: string | null) {
    const row = await this.prisma.stockClosing.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
    if (!row) throw new NotFoundException('No such closing-stock entry.');

    return this.prisma.$transaction(async (tx) => {
      for (const sourceType of ['CLOSING_STOCK', 'OPENING_STOCK'] as const) {
        await this.posting.reverseDocument(tx, {
          tenantId,
          sourceType,
          sourceId: row.id,
          // Dated on the entry's own day, not today: reversing a March
          // closing in December must not move March's profit into December.
          date:
            sourceType === 'CLOSING_STOCK'
              ? row.asOn
              : new Date(row.asOn.getTime() + 24 * 60 * 60 * 1000),
          createdById: userId,
          narration: 'Closing stock withdrawn',
        });
      }

      const saved = await tx.stockClosing.update({
        where: { id: row.id },
        data: { deletedAt: new Date() },
      });

      return {
        ...saved,
        amount: Number(saved.amount),
        valuation: Number(saved.valuation),
        effect:
          'Both entries were reversed, not deleted. The originals and their ' +
          'reversals stay in the Day Book, so any statement printed before ' +
          'today still reproduces.',
      };
    });
  }
}
