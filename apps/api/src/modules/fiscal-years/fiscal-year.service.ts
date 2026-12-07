import { BadRequestException, Injectable } from '@nestjs/common';
import {
  indianFiscalYearBounds,
  periodClosedMessage,
  periodLockStatus,
  startOfUtcDay,
} from '@billnova/billing-engine';
import type { FiscalYear } from '@prisma/client';

import { PrismaService } from '../../database/prisma.service';

/**
 * Fiscal years and the period lock -- the database-facing half.
 *
 * The decisions live in `@billnova/billing-engine/fiscal-year`, which is pure
 * and unit-tested at the 31 March / 1 April boundary. This class only loads
 * rows, and turns a locked period into an error a user can act on.
 *
 * Every document write path calls `assertPeriodOpen` before it writes. A
 * tenant with no fiscal years is unlocked -- absence of a period is absence of
 * a close decision, not a close -- so this is inert for the 17 live tenants
 * until someone creates and closes a year.
 *
 * See docs/ACCOUNTING_ROADMAP.md section 3 (F4).
 */
@Injectable()
export class FiscalYearService {
  constructor(private prisma: PrismaService) {}

  /** A tenant's fiscal years, oldest first. */
  async list(tenantId: string): Promise<FiscalYear[]> {
    return this.prisma.fiscalYear.findMany({
      where: { tenantId },
      orderBy: { startDate: 'asc' },
    });
  }

  /**
   * The fiscal year a date falls in, and whether that period is locked.
   *
   * This is the question every write path asks, and the only one callers
   * should need: `locked` already accounts for a tenant having no periods.
   */
  async resolve(
    tenantId: string,
    date: Date,
  ): Promise<{
    fiscalYear: FiscalYear | null;
    locked: boolean;
    reason: 'OPEN' | 'CLOSED' | 'NO_FISCAL_YEAR';
  }> {
    // Only periods that could contain the date, rather than the tenant's whole
    // history. A tenant will have a handful of rows, but the query should still
    // say what it means.
    const day = startOfUtcDay(date);

    const candidates = await this.prisma.fiscalYear.findMany({
      where: {
        tenantId,
        startDate: { lte: day },
        endDate: { gte: day },
      },
      orderBy: { startDate: 'asc' },
    });

    // `FiscalYear` satisfies `FiscalYearPeriod` structurally, so the pure
    // resolver takes the rows as they are. It re-checks containment itself,
    // flattening the time of day, which the SQL above cannot do.
    return periodLockStatus(candidates, date);
  }

  /**
   * Refuses the write if `date` falls in a closed period.
   *
   * `documentLabel` appears in the message ("invoice", "purchase"), so the user
   * is told what was refused as well as why.
   *
   * `BadRequestException` rather than `ForbiddenException`: the request is not
   * unauthorised, it is malformed for the current state of the books, and the
   * fix is to change the date or reopen the year. Both are in the message.
   */
  async assertPeriodOpen(
    tenantId: string,
    date: Date,
    documentLabel: string,
  ): Promise<void> {
    const { fiscalYear, locked } = await this.resolve(tenantId, date);

    if (!locked || !fiscalYear) return;

    throw new BadRequestException(
      periodClosedMessage(
        documentLabel,
        date,
        fiscalYear.name,
        fiscalYear.endDate,
      ),
    );
  }

  /**
   * The guard for an edit, which has two dates to answer for: where the
   * document is now, and where the edit would move it to.
   *
   * Checking only the new date would let a document be dragged *out* of a
   * closed period, which changes that period's figures just as much as
   * dragging one in. Both ends have to be open.
   *
   * `newDate` is optional because most edits do not touch the date; when it is
   * the same day as the current one the second check is skipped, so an
   * unchanged date costs one query rather than two.
   */
  async assertPeriodOpenForEdit(
    tenantId: string,
    currentDate: Date,
    newDate: Date | null | undefined,
    documentLabel: string,
  ): Promise<void> {
    await this.assertPeriodOpen(tenantId, currentDate, documentLabel);

    if (
      newDate &&
      startOfUtcDay(newDate).getTime() !== startOfUtcDay(currentDate).getTime()
    ) {
      await this.assertPeriodOpen(tenantId, newDate, documentLabel);
    }
  }

  /**
   * Creates the Indian fiscal year (1 April - 31 March) containing `date`, or
   * returns it if it already exists.
   *
   * Nothing calls this automatically. Creating periods for a tenant is a
   * decision with consequences -- the first closed year starts refusing writes
   * -- so it is an explicit action, not a side effect of the first invoice.
   */
  async ensureFiscalYearFor(
    tenantId: string,
    date: Date = new Date(),
  ): Promise<FiscalYear> {
    const bounds = indianFiscalYearBounds(date);

    const existing = await this.prisma.fiscalYear.findFirst({
      where: { tenantId, startDate: bounds.startDate },
    });

    if (existing) return existing;

    return this.prisma.fiscalYear.create({
      data: {
        tenantId,
        name: bounds.name,
        startDate: bounds.startDate,
        endDate: bounds.endDate,
      },
    });
  }

  /**
   * Closes a fiscal year. From here on, writes to documents dated inside it are
   * refused -- which is the point, and why `closedById` is recorded.
   */
  async close(
    tenantId: string,
    fiscalYearId: string,
    closedById?: string,
    closeNote?: string,
  ): Promise<FiscalYear> {
    const fiscalYear = await this.prisma.fiscalYear.findFirst({
      where: { id: fiscalYearId, tenantId },
    });

    if (!fiscalYear) {
      throw new BadRequestException('Fiscal year not found for this business.');
    }

    if (fiscalYear.isClosed) return fiscalYear;

    return this.prisma.fiscalYear.update({
      where: { id: fiscalYear.id },
      data: {
        isClosed: true,
        closedAt: new Date(),
        closedById: closedById ?? null,
        closeNote: closeNote ?? null,
      },
    });
  }

  /**
   * Reopens a closed fiscal year, which is the documented way out of a refused
   * write. The close details are cleared, and the reopen is itself recorded in
   * `audit_logs` by the client extension -- so "who reopened the books" is
   * answerable, which is the reason reopening is allowed at all.
   */
  async reopen(tenantId: string, fiscalYearId: string): Promise<FiscalYear> {
    const fiscalYear = await this.prisma.fiscalYear.findFirst({
      where: { id: fiscalYearId, tenantId },
    });

    if (!fiscalYear) {
      throw new BadRequestException('Fiscal year not found for this business.');
    }

    return this.prisma.fiscalYear.update({
      where: { id: fiscalYear.id },
      data: { isClosed: false, closedAt: null, closedById: null },
    });
  }
}
