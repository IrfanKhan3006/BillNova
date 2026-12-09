import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  IsArray,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { Role } from '@prisma/client';

import { MANUAL_VOUCHER_TYPES } from '@billnova/billing-engine';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';

import { ChartOfAccountsService } from './chart-of-accounts.service';
import { LedgerReportsService } from './ledger-reports.service';
import { VouchersService } from './vouchers.service';

class VoucherLineDto {
  @IsString()
  ledgerCode: string;

  @IsIn(['DEBIT', 'CREDIT'])
  side: 'DEBIT' | 'CREDIT';

  @IsNumber()
  amount: number;

  @IsOptional()
  @IsString()
  partyId?: string;

  @IsOptional()
  @IsString()
  costCentre?: string;

  @IsOptional()
  @IsString()
  narration?: string;
}

class CreateVoucherDto {
  @IsIn([...MANUAL_VOUCHER_TYPES])
  type: 'JOURNAL' | 'CONTRA' | 'RECEIPT' | 'PAYMENT';

  @IsOptional()
  @IsString()
  date?: string;

  @IsOptional()
  @IsString()
  narration?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => VoucherLineDto)
  lines: VoucherLineDto[];
}

class OpeningBalanceDto {
  @IsString()
  ledgerCode: string;

  @IsNumber()
  amount: number;

  @IsOptional()
  @IsString()
  partyId?: string;
}

class SetOpeningBalancesDto {
  @IsOptional()
  @IsString()
  date?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OpeningBalanceDto)
  balances: OpeningBalanceDto[];

  @IsOptional()
  @IsString()
  suspenseLedgerCode?: string;
}

class CreateLedgerDto {
  @IsString()
  code: string;

  @IsString()
  name: string;

  @IsString()
  groupCode: string;

  @IsOptional()
  @IsNumber()
  openingBalance?: number;
}

class UpdateLedgerDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  groupCode?: string;

  @IsOptional()
  isActive?: boolean;
}

class SetSlotDto {
  @IsString()
  slot: string;

  @IsString()
  ledgerCode: string;
}

/**
 * Accounting: the chart of accounts, manual vouchers and the statements.
 *
 * Every statement route calls `assertEnabled` first. Posting is not gated --
 * the ledger builds for every tenant from the day Phase 1 ships -- but the
 * default chart of accounts has not been reviewed by a practising CA
 * (roadmap R6), so no tenant sees a Balance Sheet derived from it until
 * someone switches `accountingEnabled` on for them.
 *
 * Statements and the chart are ADMIN-only. The coarse `Role` enum has no
 * finer grain yet (roadmap section 6), and a USER who may only create and
 * print bills has no business reading a Balance Sheet or raising a journal
 * voucher.
 */
@ApiTags('Accounting')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
@Controller('accounting')
export class AccountingController {
  constructor(
    private readonly chart: ChartOfAccountsService,
    private readonly reports: LedgerReportsService,
    private readonly vouchers: VouchersService,
  ) {}

  /** Parses the from/to query pair once, for every statement route. */
  private period(from?: string, to?: string) {
    return {
      from: from ? new Date(from) : null,
      // An end date with no time means "that whole day", so it is pushed to
      // the last instant of it. Without this, a statement to 31 March omits
      // everything posted on 31 March, which is the single most-reported bug
      // class in a date-filtered financial report.
      to: to ? new Date(new Date(to).setUTCHours(23, 59, 59, 999)) : null,
    };
  }

  // ─── Chart of accounts ──────────────────────────────────────────────────

  @Get('chart')
  @ApiOperation({ summary: 'The chart of accounts, as a tree' })
  async chartTree(@CurrentUser() user: any) {
    await this.reports.assertEnabled(user.tenantId);
    await this.chart.ensureSeeded(user.tenantId);
    return this.chart.tree(user.tenantId);
  }

  @Get('ledgers')
  @ApiOperation({ summary: 'Flat ledger list, for a voucher form' })
  async ledgers(@CurrentUser() user: any) {
    await this.reports.assertEnabled(user.tenantId);
    await this.chart.ensureSeeded(user.tenantId);
    return this.chart.listLedgers(user.tenantId);
  }

  @Post('ledgers')
  @ApiOperation({ summary: 'Add a ledger to the chart' })
  async createLedger(@CurrentUser() user: any, @Body() dto: CreateLedgerDto) {
    await this.reports.assertEnabled(user.tenantId);
    return this.chart.createLedger(user.tenantId, dto);
  }

  @Patch('ledgers/:id')
  @ApiOperation({ summary: 'Rename a ledger, or move it to another group' })
  async updateLedger(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: UpdateLedgerDto,
  ) {
    await this.reports.assertEnabled(user.tenantId);
    return this.chart.updateLedger(user.tenantId, id, dto);
  }

  @Get('posting-map')
  @ApiOperation({ summary: 'Which ledger each posting slot points at' })
  async postingMap(@CurrentUser() user: any) {
    await this.reports.assertEnabled(user.tenantId);
    return this.chart.postingMap(user.tenantId);
  }

  @Post('posting-map')
  @ApiOperation({ summary: 'Point a posting slot at a different ledger' })
  async setSlot(@CurrentUser() user: any, @Body() dto: SetSlotDto) {
    await this.reports.assertEnabled(user.tenantId);
    await this.chart.setSlot(user.tenantId, dto.slot, dto.ledgerCode);
    return this.chart.postingMap(user.tenantId);
  }

  // ─── Vouchers ───────────────────────────────────────────────────────────

  @Post('vouchers')
  @ApiOperation({ summary: 'Raise a journal, contra, receipt or payment voucher' })
  async createVoucher(@CurrentUser() user: any, @Body() dto: CreateVoucherDto) {
    await this.reports.assertEnabled(user.tenantId);
    return this.vouchers.create(user.tenantId, dto, user.id ?? user.userId);
  }

  @Post('vouchers/:id/reverse')
  @ApiOperation({ summary: 'Reverse a manual voucher (there is no edit)' })
  async reverseVoucher(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: { date?: string },
  ) {
    await this.reports.assertEnabled(user.tenantId);
    return this.vouchers.reverse(
      user.tenantId,
      id,
      body?.date,
      user.id ?? user.userId,
    );
  }

  @Post('opening-balances')
  @ApiOperation({ summary: "Set the tenant's opening balances" })
  async setOpeningBalances(
    @CurrentUser() user: any,
    @Body() dto: SetOpeningBalancesDto,
  ) {
    await this.reports.assertEnabled(user.tenantId);
    return this.vouchers.setOpeningBalances(
      user.tenantId,
      dto,
      user.id ?? user.userId,
    );
  }

  // ─── Statements ─────────────────────────────────────────────────────────

  @Get('day-book')
  @ApiOperation({ summary: 'Every voucher in the period, newest first' })
  async dayBook(
    @CurrentUser() user: any,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('type') type?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    await this.reports.assertEnabled(user.tenantId);
    return this.reports.dayBook(user.tenantId, this.period(from, to), {
      type,
      limit: limit ? Number(limit) : undefined,
      offset: offset ? Number(offset) : undefined,
    });
  }

  @Get('ledger/:code')
  @ApiOperation({ summary: 'General Ledger for one account' })
  async generalLedger(
    @CurrentUser() user: any,
    @Param('code') code: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    await this.reports.assertEnabled(user.tenantId);
    return this.reports.generalLedger(
      user.tenantId,
      code,
      this.period(from, to),
    );
  }

  @Get('trial-balance')
  @ApiOperation({ summary: 'Trial Balance' })
  async trialBalance(
    @CurrentUser() user: any,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    await this.reports.assertEnabled(user.tenantId);
    return this.reports.trialBalance(user.tenantId, this.period(from, to));
  }

  @Get('profit-and-loss')
  @ApiOperation({ summary: 'Profit & Loss' })
  async profitAndLoss(
    @CurrentUser() user: any,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    await this.reports.assertEnabled(user.tenantId);
    return this.reports.profitAndLoss(user.tenantId, this.period(from, to));
  }

  @Get('balance-sheet')
  @ApiOperation({ summary: 'Balance Sheet' })
  async balanceSheet(
    @CurrentUser() user: any,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    await this.reports.assertEnabled(user.tenantId);
    return this.reports.balanceSheet(user.tenantId, this.period(from, to));
  }

  @Get('party-balances/:which')
  @ApiOperation({
    summary: 'Debtor or creditor balances by party (the control-ledger view)',
  })
  async partyBalances(
    @CurrentUser() user: any,
    @Param('which') which: string,
    @Query('to') to?: string,
  ) {
    await this.reports.assertEnabled(user.tenantId);
    return this.reports.partyBalances(
      user.tenantId,
      which.toUpperCase() === 'CREDITORS' ? 'CREDITORS' : 'DEBTORS',
      this.period(undefined, to),
    );
  }
}
