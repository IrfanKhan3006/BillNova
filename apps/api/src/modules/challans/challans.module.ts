import { Module } from '@nestjs/common';
import { ChallansController } from './challans.controller';
import { ChallansService } from './challans.service';
import { PrismaModule } from '../../database/prisma.module';
import { FiscalYearsModule } from '../fiscal-years/fiscal-years.module';
import { InvoicesModule } from '../invoices/invoices.module';
import { StockModule } from '../stock/stock.module';

@Module({
  imports: [PrismaModule, InvoicesModule, StockModule, FiscalYearsModule],
  controllers: [ChallansController],
  providers: [ChallansService],
  exports: [ChallansService],
})
export class ChallansModule {}
