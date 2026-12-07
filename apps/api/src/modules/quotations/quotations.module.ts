import { Module } from '@nestjs/common';
import { QuotationsController } from './quotations.controller';
import { QuotationsService } from './quotations.service';
import { PrismaModule } from '../../database/prisma.module';
import { FiscalYearsModule } from '../fiscal-years/fiscal-years.module';

@Module({
  imports: [PrismaModule, FiscalYearsModule],
  controllers: [QuotationsController],
  providers: [QuotationsService],
  exports: [QuotationsService],
})
export class QuotationsModule {}
