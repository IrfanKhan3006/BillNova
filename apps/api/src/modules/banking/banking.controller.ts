import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import {
  IsBoolean,
  IsDateString,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
} from 'class-validator';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { BankAccountsService } from './bank-accounts.service';
import { ChequesService } from './cheques.service';
import { StatementsService } from './statements.service';

const TYPES = ['SAVINGS', 'CURRENT', 'OD', 'CC'];

class CreateBankAccountDto {
  @IsString() name: string;
  @IsOptional() @IsString() bankName?: string;
  @IsOptional() @IsString() accountNumber?: string;
  @IsOptional() @IsString() ifsc?: string;
  @IsOptional() @IsString() branch?: string;
  @IsOptional() @IsIn(TYPES) accountType?: string;
  @IsOptional() @IsBoolean() isDefault?: boolean;
}

const DIRECTIONS = ['INWARD', 'OUTWARD'];

class CreateChequeDto {
  @IsIn(DIRECTIONS) direction: string;
  @IsString() chequeNumber: string;
  /** The date written on the cheque. Future = post-dated = nothing posts. */
  @IsDateString() instrumentDate: string;
  @IsNumber() amount: number;
  @IsOptional() @IsString() drawnOnBank?: string;
  @IsOptional() @IsString() bankAccountId?: string;
  @IsOptional() @IsString() customerId?: string;
  @IsOptional() @IsString() vendorId?: string;
  @IsOptional() @IsString() invoiceId?: string;
  @IsOptional() @IsString() purchaseInvoiceId?: string;
  @IsOptional() @IsString() notes?: string;
}

class ClearChequeDto {
  @IsOptional() @IsDateString() clearedOn?: string;
}

class BounceChequeDto {
  @IsOptional() @IsString() reason?: string;
  @IsOptional() @IsDateString() bouncedOn?: string;
}

class DepositChequeDto {
  @IsOptional() @IsString() bankAccountId?: string;
}

class ImportStatementDto {
  /** The file's text. Sent as a string so no multipart handling is needed. */
  @IsString()
  csv: string;
}

class MatchDto {
  @IsString()
  entryId: string;
}

class IgnoreDto {
  @IsOptional()
  @IsBoolean()
  ignored?: boolean;
}

class UpdateBankAccountDto {
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsString() bankName?: string;
  @IsOptional() @IsString() accountNumber?: string;
  @IsOptional() @IsString() ifsc?: string;
  @IsOptional() @IsString() branch?: string;
  @IsOptional() @IsIn(TYPES) accountType?: string;
  @IsOptional() @IsBoolean() isDefault?: boolean;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

/**
 * Bank accounts. ADMIN-only: these are the tenant's own account details and
 * they carry a balance, so a USER who raises bills has no reason to see them.
 */
@ApiTags('Banking')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
@Controller('banking')
export class BankingController {
  constructor(
    private readonly accounts: BankAccountsService,
    private readonly statements: StatementsService,
    private readonly cheques: ChequesService,
  ) {}

  // --- Statements and reconciliation ------------------------------------
  //
  // Routed under an account, because a statement line without an account is
  // meaningless and a reconciliation is always of one account.

  @Post('accounts/:id/statement')
  @ApiOperation({
    summary: 'Import a statement CSV. Writes no journal entries.',
  })
  async importStatement(
    @CurrentUser() user: { tenantId: string },
    @Param('id') id: string,
    @Body() dto: ImportStatementDto,
  ) {
    return this.statements.import(user.tenantId, id, dto.csv);
  }

  @Get('accounts/:id/statement')
  @ApiOperation({ summary: 'Imported statement lines' })
  async statementLines(
    @CurrentUser() user: { tenantId: string },
    @Param('id') id: string,
    @Query('status') status?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.statements.lines(user.tenantId, id, { status, from, to });
  }

  @Get('accounts/:id/reconciliation')
  @ApiOperation({ summary: 'What the books and the bank each say' })
  async reconciliation(
    @CurrentUser() user: { tenantId: string },
    @Param('id') id: string,
  ) {
    return this.statements.summary(user.tenantId, id);
  }

  @Get('statement-lines/:lineId/suggestions')
  @ApiOperation({ summary: 'Candidate entries for a statement line' })
  async suggestions(
    @CurrentUser() user: { tenantId: string },
    @Param('lineId') lineId: string,
  ) {
    return this.statements.suggestions(user.tenantId, lineId);
  }

  @Post('statement-lines/:lineId/match')
  @ApiOperation({ summary: 'Link a statement line to a journal entry' })
  async match(
    @CurrentUser() user: { tenantId: string; id?: string; userId?: string },
    @Param('lineId') lineId: string,
    @Body() dto: MatchDto,
  ) {
    return this.statements.match(
      user.tenantId,
      lineId,
      dto.entryId,
      user.id ?? user.userId ?? null,
    );
  }

  @Post('statement-lines/:lineId/unmatch')
  @ApiOperation({ summary: 'Release a match' })
  async unmatch(
    @CurrentUser() user: { tenantId: string },
    @Param('lineId') lineId: string,
  ) {
    return this.statements.unmatch(user.tenantId, lineId);
  }

  @Post('statement-lines/:lineId/ignore')
  @ApiOperation({ summary: 'Set a line aside, or bring it back' })
  async ignore(
    @CurrentUser() user: { tenantId: string },
    @Param('lineId') lineId: string,
    @Body() dto: IgnoreDto,
  ) {
    return this.statements.ignore(
      user.tenantId,
      lineId,
      dto.ignored !== false,
    );
  }

  @Delete('statement-imports/:batchId')
  @ApiOperation({ summary: 'Undo an import, keeping any matched lines' })
  async undoImport(
    @CurrentUser() user: { tenantId: string },
    @Param('batchId') batchId: string,
  ) {
    return this.statements.undoImport(user.tenantId, batchId);
  }

  // --- Accounts ----------------------------------------------------------

  // ---- Cheques and PDCs -------------------------------------------------

  @Get('cheques')
  @ApiOperation({
    summary: 'Cheques on hand, issued and post-dated',
  })
  async listCheques(
    @CurrentUser() user: { tenantId: string },
    @Query('status') status?: string,
    @Query('direction') direction?: string,
    @Query('dueBy') dueBy?: string,
  ) {
    return this.cheques.list(user.tenantId, { status, direction, dueBy });
  }

  @Post('cheques')
  @ApiOperation({
    summary: 'Record a cheque. A post-dated one posts nothing until presented',
  })
  async createCheque(
    @CurrentUser() user: { tenantId: string; id?: string },
    @Body() body: CreateChequeDto,
  ) {
    return this.cheques.create(user.tenantId, body, user.id);
  }

  @Post('cheques/:id/present')
  @ApiOperation({
    summary: 'A post-dated cheque has come due: turn it into a payment',
  })
  async presentCheque(
    @CurrentUser() user: { tenantId: string },
    @Param('id') id: string,
  ) {
    return this.cheques.present(user.tenantId, id);
  }

  @Post('cheques/:id/deposit')
  @ApiOperation({ summary: 'Handed to the bank. Posts nothing' })
  async depositCheque(
    @CurrentUser() user: { tenantId: string },
    @Param('id') id: string,
    @Body() body: DepositChequeDto,
  ) {
    return this.cheques.deposit(user.tenantId, id, body?.bankAccountId);
  }

  @Post('cheques/:id/clear')
  @ApiOperation({
    summary: "Credited by the bank: moves it to the account, on the bank's date",
  })
  async clearCheque(
    @CurrentUser() user: { tenantId: string },
    @Param('id') id: string,
    @Body() body: ClearChequeDto,
  ) {
    return this.cheques.clear(user.tenantId, id, body ?? {});
  }

  @Post('cheques/:id/bounce')
  @ApiOperation({ summary: 'Returned unpaid: the debt goes back on the party' })
  async bounceCheque(
    @CurrentUser() user: { tenantId: string },
    @Param('id') id: string,
    @Body() body: BounceChequeDto,
  ) {
    return this.cheques.bounce(user.tenantId, id, body ?? {});
  }

  @Post('cheques/:id/cancel')
  @ApiOperation({ summary: 'Tear up a post-dated cheque before it posts' })
  async cancelCheque(
    @CurrentUser() user: { tenantId: string },
    @Param('id') id: string,
  ) {
    return this.cheques.cancel(user.tenantId, id);
  }

  // ---- Accounts ---------------------------------------------------------

  @Get('accounts')
  @ApiOperation({ summary: 'Bank accounts, with balances read from the journal' })
  async list(@CurrentUser() user: { tenantId: string }) {
    return this.accounts.list(user.tenantId);
  }

  @Get('accounts/:id')
  @ApiOperation({ summary: 'One bank account' })
  async get(
    @CurrentUser() user: { tenantId: string },
    @Param('id') id: string,
  ) {
    return this.accounts.get(user.tenantId, id);
  }

  @Post('accounts')
  @ApiOperation({ summary: 'Add a bank account, with its own ledger' })
  async create(
    @CurrentUser() user: { tenantId: string; id?: string; userId?: string },
    @Body() dto: CreateBankAccountDto,
  ) {
    return this.accounts.create(
      user.tenantId,
      user.id ?? user.userId ?? null,
      dto,
    );
  }

  @Patch('accounts/:id')
  @ApiOperation({ summary: 'Update a bank account' })
  async update(
    @CurrentUser() user: { tenantId: string },
    @Param('id') id: string,
    @Body() dto: UpdateBankAccountDto,
  ) {
    return this.accounts.update(user.tenantId, id, dto);
  }

  @Delete('accounts/:id')
  @ApiOperation({ summary: 'Close a bank account that has no entries' })
  async remove(
    @CurrentUser() user: { tenantId: string },
    @Param('id') id: string,
  ) {
    return this.accounts.remove(user.tenantId, id);
  }
}
