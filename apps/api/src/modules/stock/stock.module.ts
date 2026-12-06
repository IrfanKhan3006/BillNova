import { Module } from '@nestjs/common';

import { PrismaModule } from '../../database/prisma.module';
import { StockService } from './stock.service';

/**
 * The stock ledger (roadmap F3). No controller yet: nothing user-facing has
 * been added, exactly as Phase 0 requires. The service is consumed by the
 * document modules that move stock.
 */
@Module({
  imports: [PrismaModule],
  providers: [StockService],
  exports: [StockService],
})
export class StockModule {}
