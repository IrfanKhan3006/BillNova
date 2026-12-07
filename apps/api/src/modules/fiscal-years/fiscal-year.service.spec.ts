import { BadRequestException } from '@nestjs/common';

import { FiscalYearService } from './fiscal-year.service';
import { PrismaService } from '../../database/prisma.service';

/**
 * The period lock's guard, exercised against a fake `fiscalYear` table.
 *
 * The date arithmetic itself is tested in `@billnova/billing-engine`; what is
 * tested here is the half that decides whether a *write* is allowed, including
 * the case the pure resolver cannot see: an edit has two dates, and either one
 * landing in a closed year has to refuse the write.
 */

const CLOSED = {
  id: 'fy-2024',
  tenantId: 't1',
  name: 'FY 2024-25',
  startDate: new Date('2024-04-01T00:00:00.000Z'),
  endDate: new Date('2025-03-31T00:00:00.000Z'),
  isClosed: true,
  closedAt: new Date('2025-04-10T00:00:00.000Z'),
  closedById: 'u1',
  closeNote: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

const OPEN = {
  ...CLOSED,
  id: 'fy-2025',
  name: 'FY 2025-26',
  startDate: new Date('2025-04-01T00:00:00.000Z'),
  endDate: new Date('2026-03-31T00:00:00.000Z'),
  isClosed: false,
  closedAt: null,
  closedById: null,
};

function serviceWith(years: unknown[]) {
  const findMany = jest.fn(
    async ({ where }: { where: { startDate: { lte: Date } } }) =>
      // Mirrors the real query: only periods that could contain the date.
      (years as typeof CLOSED[]).filter(
        (y) =>
          y.startDate <= where.startDate.lte && y.endDate >= where.startDate.lte,
      ),
  );

  const prisma = { fiscalYear: { findMany } } as unknown as PrismaService;
  return { service: new FiscalYearService(prisma), findMany };
}

describe('FiscalYearService period lock', () => {
  it('allows a write when the tenant has no fiscal years at all', async () => {
    // The 17 live tenants are in this state: no period means no close
    // decision, so nothing is refused.
    const { service } = serviceWith([]);
    await expect(
      service.assertPeriodOpen('t1', new Date('2024-06-01'), 'invoice'),
    ).resolves.toBeUndefined();
  });

  it('allows a write dated into an open year', async () => {
    const { service } = serviceWith([CLOSED, OPEN]);
    await expect(
      service.assertPeriodOpen('t1', new Date('2025-06-01'), 'invoice'),
    ).resolves.toBeUndefined();
  });

  it('refuses a write dated into a closed year, naming the document', async () => {
    const { service } = serviceWith([CLOSED, OPEN]);
    await expect(
      service.assertPeriodOpen('t1', new Date('2024-06-01'), 'credit note'),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.assertPeriodOpen('t1', new Date('2024-06-01'), 'credit note'),
    ).rejects.toThrow(/credit note/);
  });

  describe('assertPeriodOpenForEdit', () => {
    it('refuses an edit to a document sitting in a closed year', async () => {
      const { service } = serviceWith([CLOSED, OPEN]);
      await expect(
        service.assertPeriodOpenForEdit(
          't1',
          new Date('2024-06-01'),
          new Date('2025-06-01'),
          'invoice',
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('refuses an edit that would move a document into a closed year', async () => {
      // The direction that is easy to miss: the document is currently fine,
      // and the edit is what would corrupt the closed period.
      const { service } = serviceWith([CLOSED, OPEN]);
      await expect(
        service.assertPeriodOpenForEdit(
          't1',
          new Date('2025-06-01'),
          new Date('2024-06-01'),
          'invoice',
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('allows an edit entirely within an open year', async () => {
      const { service } = serviceWith([CLOSED, OPEN]);
      await expect(
        service.assertPeriodOpenForEdit(
          't1',
          new Date('2025-06-01'),
          new Date('2025-07-01'),
          'invoice',
        ),
      ).resolves.toBeUndefined();
    });

    it('costs one query when the date is not being changed', async () => {
      const { service, findMany } = serviceWith([CLOSED, OPEN]);
      await service.assertPeriodOpenForEdit(
        't1',
        new Date('2025-06-01'),
        null,
        'invoice',
      );
      expect(findMany).toHaveBeenCalledTimes(1);
    });

    it('costs one query when the date is re-sent as the same day', async () => {
      // An edit form that always sends every field would otherwise double the
      // cost of every save.
      const { service, findMany } = serviceWith([CLOSED, OPEN]);
      await service.assertPeriodOpenForEdit(
        't1',
        new Date('2025-06-01T04:30:00.000Z'),
        new Date('2025-06-01T18:00:00.000Z'),
        'invoice',
      );
      expect(findMany).toHaveBeenCalledTimes(1);
    });
  });
});
