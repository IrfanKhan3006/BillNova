import { Module } from '@nestjs/common';

import { PrismaModule } from '../../database/prisma.module';
import { GstController } from './gst.controller';
import { Gstr1Service } from './gstr1.service';
import { ReconciliationService } from './reconciliation.service';
import { RegistersService } from './registers.service';

/**
 * GST returns and registers (roadmap Phase 2).
 *
 * Starts with the registers, because they are the readable intermediate every
 * return is checked against. The return generators land here next.
 */
@Module({
  imports: [PrismaModule],
  controllers: [GstController],
  providers: [RegistersService, Gstr1Service, ReconciliationService],
  exports: [RegistersService, Gstr1Service, ReconciliationService],
})
export class GstModule {}
