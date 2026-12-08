import { Module } from '@nestjs/common';
import {
  InvoicesController,
  PublicBillsController,
} from './invoices.controller';
import { InvoicesService } from './invoices.service';
import { PrismaModule } from '../../database/prisma.module';
import { FiscalYearsModule } from '../fiscal-years/fiscal-years.module';
import { StockModule } from '../stock/stock.module';
import { AccountingModule } from '../accounting/accounting.module';
import { SubscriptionModule } from '../subscription/subscription.module';

@Module({
  imports: [
    PrismaModule,
    SubscriptionModule,
    StockModule,
    FiscalYearsModule,
    AccountingModule,
  ],
  controllers: [InvoicesController, PublicBillsController],
  providers: [InvoicesService],
  exports: [InvoicesService],
})
export class InvoicesModule {}
