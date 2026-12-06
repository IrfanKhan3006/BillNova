import { Module } from '@nestjs/common';
import {
  InvoicesController,
  PublicBillsController,
} from './invoices.controller';
import { InvoicesService } from './invoices.service';
import { PrismaModule } from '../../database/prisma.module';
import { StockModule } from '../stock/stock.module';
import { SubscriptionModule } from '../subscription/subscription.module';

@Module({
  imports: [PrismaModule, SubscriptionModule, StockModule],
  controllers: [InvoicesController, PublicBillsController],
  providers: [InvoicesService],
  exports: [InvoicesService],
})
export class InvoicesModule {}
