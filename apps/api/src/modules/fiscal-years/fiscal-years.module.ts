import { Module } from '@nestjs/common';

import { PrismaModule } from '../../database/prisma.module';
import { FiscalYearService } from './fiscal-year.service';

/**
 * Fiscal years and the period lock (Phase 0 / F4).
 *
 * Exported, not global: a module that writes documents imports this and calls
 * `assertPeriodOpen`. There is no controller yet -- closing and reopening a
 * year needs finer-grained roles than the current coarse `Role` enum offers
 * (see docs/ACCOUNTING_ROADMAP.md section 6), so exposing it over HTTP waits
 * for that.
 */
@Module({
  imports: [PrismaModule],
  providers: [FiscalYearService],
  exports: [FiscalYearService],
})
export class FiscalYearsModule {}
