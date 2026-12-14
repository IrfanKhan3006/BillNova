import { Module } from '@nestjs/common';

import { PrismaModule } from '../../database/prisma.module';
import { AccountingModule } from '../accounting/accounting.module';
import { BankAccountsService } from './bank-accounts.service';
import { BankingController } from './banking.controller';
import { ChequesService } from './cheques.service';
import { StatementsService } from './statements.service';

@Module({
  imports: [PrismaModule, AccountingModule],
  controllers: [BankingController],
  providers: [BankAccountsService, StatementsService, ChequesService],
  exports: [BankAccountsService, StatementsService, ChequesService],
})
export class BankingModule {}
