import { Module } from '@nestjs/common';

import { PrismaModule } from '../../database/prisma.module';
import { BranchesController } from './branches.controller';
import { BranchesService } from './branches.service';

@Module({
  imports: [PrismaModule],
  controllers: [BranchesController],
  providers: [BranchesService],
  // Exported so the document modules can resolve the branch on the way in.
  // That gate is what decides which series numbers the document and which
  // cost centre its posting carries.
  exports: [BranchesService],
})
export class BranchesModule {}
