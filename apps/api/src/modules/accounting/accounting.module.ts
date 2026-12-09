import { Module } from '@nestjs/common';

import { PrismaModule } from '../../database/prisma.module';
import { FiscalYearsModule } from '../fiscal-years/fiscal-years.module';
import { AccountingController } from './accounting.controller';
import { ChartOfAccountsService } from './chart-of-accounts.service';
import { LedgerReportsService } from './ledger-reports.service';
import { PostingService } from './posting.service';
import { VouchersService } from './vouchers.service';

/**
 * The ledger (roadmap Phase 1).
 *
 * `PostingService` is exported because every document module needs it -- an
 * invoice, a purchase, a payment and both note types post through it. Nothing
 * else writes a journal row.
 *
 * The controller is ADMIN-only and every statement route is gated on
 * `Tenant.accountingEnabled`, which defaults to false. Posting is not gated:
 * the ledger builds for all 17 live tenants from day one, so the data is real
 * and the backfill is a real backfill, but nobody reads a statement off an
 * un-reviewed chart of accounts until they are switched on.
 */
@Module({
  imports: [PrismaModule, FiscalYearsModule],
  controllers: [AccountingController],
  providers: [
    ChartOfAccountsService,
    PostingService,
    LedgerReportsService,
    VouchersService,
  ],
  exports: [ChartOfAccountsService, PostingService, LedgerReportsService],
})
export class AccountingModule {}
