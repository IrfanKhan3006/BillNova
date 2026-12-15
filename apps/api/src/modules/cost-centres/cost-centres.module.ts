import { Module } from '@nestjs/common';

import { PrismaModule } from '../../database/prisma.module';
import { CostCentreReportsService } from './cost-centre-reports.service';
import { CostCentresController } from './cost-centres.controller';
import { CostCentresService } from './cost-centres.service';

@Module({
  imports: [PrismaModule],
  controllers: [CostCentresController],
  providers: [CostCentresService, CostCentreReportsService],
  // Exported so the document modules can resolve a code on the way in. That
  // gate is what keeps `JournalLine.costCentre` from drifting back into the
  // free text it was for three phases.
  exports: [CostCentresService],
})
export class CostCentresModule {}
