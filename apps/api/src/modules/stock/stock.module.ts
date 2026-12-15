import { Module } from '@nestjs/common';

import { PrismaModule } from '../../database/prisma.module';
import { AccountingModule } from '../accounting/accounting.module';
import { StockClosingService } from './stock-closing.service';
import { StockController } from './stock.controller';
import { StockDocumentsService } from './stock-documents.service';
import { StockReportsService } from './stock-reports.service';
import { StockService } from './stock.service';
import { WarehousesService } from './warehouses.service';

/**
 * The stock ledger (roadmap F3) and the Phase 3 features built on it:
 * warehouses, transfers, adjustments, stock journals, and the four reports a
 * mutable counter could never have produced -- valuation, lots, expiry and
 * reorder.
 *
 * `StockService` is still consumed directly by every document module that
 * moves stock; the controller is new in Phase 3.
 */
@Module({
  imports: [PrismaModule, AccountingModule],
  controllers: [StockController],
  providers: [
    StockService,
    WarehousesService,
    StockDocumentsService,
    StockReportsService,
    StockClosingService,
  ],
  exports: [StockService, WarehousesService],
})
export class StockModule {}
