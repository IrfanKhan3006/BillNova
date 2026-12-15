import { Module } from '@nestjs/common';

import { PrismaModule } from '../../database/prisma.module';
import { AccountingModule } from '../accounting/accounting.module';
import { CostCentresModule } from '../cost-centres/cost-centres.module';
import { FiscalYearsModule } from '../fiscal-years/fiscal-years.module';
import { ExpensesController } from './expenses.controller';
import { ExpensesService } from './expenses.service';

/**
 * Expenses depend on the accounting module rather than the other way round:
 * posting is a service an expense uses, and `PostingService` knows nothing
 * about expenses beyond the rule in the engine's rulebook.
 */
@Module({
  imports: [
    PrismaModule,
    AccountingModule,
    FiscalYearsModule,
    CostCentresModule,
  ],
  controllers: [ExpensesController],
  providers: [ExpensesService],
  exports: [ExpensesService],
})
export class ExpensesModule {}
