import { Module } from '@nestjs/common';

import { PrismaModule } from '../../database/prisma.module';
import { AccountingModule } from '../accounting/accounting.module';
import { BankAccountsService } from './bank-accounts.service';
import { BankingController } from './banking.controller';

@Module({
  imports: [PrismaModule, AccountingModule],
  controllers: [BankingController],
  providers: [BankAccountsService],
  exports: [BankAccountsService],
})
export class BankingModule {}
