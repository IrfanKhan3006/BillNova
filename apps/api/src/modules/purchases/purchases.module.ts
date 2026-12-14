import { Module } from '@nestjs/common';
import { PurchasesController } from './purchases.controller';
import { PurchasesService } from './purchases.service';
import { PrismaModule } from '../../database/prisma.module';
import { FiscalYearsModule } from '../fiscal-years/fiscal-years.module';
import { StockModule } from '../stock/stock.module';
import { AccountingModule } from '../accounting/accounting.module';
import { SubscriptionModule } from '../subscription/subscription.module';
import { BankingModule } from '../banking/banking.module';

@Module({
  imports: [
    PrismaModule,
    SubscriptionModule,
    StockModule,
    FiscalYearsModule,
    AccountingModule,
    BankingModule,
  ],
  controllers: [PurchasesController],
  providers: [PurchasesService],
  exports: [PurchasesService],
})
export class PurchasesModule {}
