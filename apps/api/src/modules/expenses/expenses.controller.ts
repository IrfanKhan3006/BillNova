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
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { ExpensesService } from './expenses.service';

class CreateExpenseDto {
  @IsOptional()
  @IsString()
  ledgerCode?: string;

  @IsOptional()
  @IsString()
  ledgerId?: string;

  @IsOptional()
  @IsString()
  date?: string;

  @IsNumber()
  @Min(0.01, { message: 'An expense needs an amount greater than zero.' })
  amount: number;

  @IsOptional()
  @IsNumber()
  taxRate?: number;

  @IsOptional() @IsNumber() cgstAmount?: number;
  @IsOptional() @IsNumber() sgstAmount?: number;
  @IsOptional() @IsNumber() igstAmount?: number;
  @IsOptional() @IsNumber() cessAmount?: number;

  /**
   * Required, with no default. The service refuses a missing value with the
   * reason; `@IsBoolean()` here is what makes the field impossible to omit
   * rather than merely discouraged.
   */
  @IsBoolean()
  itcEligible: boolean;

  @IsIn(['CASH', 'BANK', 'CREDIT', 'cash', 'bank', 'credit'])
  settlement: string;

  @IsOptional() @IsString() vendorId?: string;
  @IsOptional() @IsString() supplierInvoiceNumber?: string;
  @IsOptional() @IsString() supplierInvoiceDate?: string;
  @IsOptional() @IsString() paymentReference?: string;
  @IsOptional() @IsString() narration?: string;

  /**
   * Which part of the business this cost belongs to, as a cost centre's code.
   * Optional: most businesses never use one. An unknown code is refused
   * rather than stored, which is what keeps the dimension usable.
   */
  @IsOptional()
  @IsString()
  costCentre?: string;
}

/**
 * Expenses (roadmap Phase 3, workstream 1).
 *
 * ADMIN-only. An expense is a posting to the books and nothing else -- there
 * is no customer-facing document and no print -- so a USER who can raise bills
 * has no reason to reach it, and giving them one would let the P&L be changed
 * by someone who never sees it.
 */
@ApiTags('Expenses')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
@Controller('expenses')
export class ExpensesController {
  constructor(private readonly expenses: ExpensesService) {}

  @Get()
  @ApiOperation({ summary: 'List expenses' })
  async list(
    @CurrentUser() user: { tenantId: string },
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('ledgerId') ledgerId?: string,
    @Query('vendorId') vendorId?: string,
  ) {
    return this.expenses.list(user.tenantId, { from, to, ledgerId, vendorId });
  }

  @Get('heads')
  @ApiOperation({ summary: 'The expense heads this tenant can post to' })
  async heads(@CurrentUser() user: { tenantId: string }) {
    return this.expenses.heads(user.tenantId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'One expense' })
  async get(
    @CurrentUser() user: { tenantId: string },
    @Param('id') id: string,
  ) {
    return this.expenses.get(user.tenantId, id);
  }

  @Post()
  @ApiOperation({ summary: 'Record an expense' })
  async create(
    @CurrentUser() user: { tenantId: string; id?: string; userId?: string },
    @Body() dto: CreateExpenseDto,
  ) {
    return this.expenses.create(
      user.tenantId,
      user.id ?? user.userId ?? null,
      dto,
    );
  }

  @Patch(':id')
  @ApiOperation({
    summary:
      'Correct an expense. Reverses the original entry and posts a new one',
  })
  async update(
    @CurrentUser() user: { tenantId: string; id?: string; userId?: string },
    @Param('id') id: string,
    @Body() dto: CreateExpenseDto,
  ) {
    return this.expenses.update(
      user.tenantId,
      id,
      user.id ?? user.userId ?? null,
      dto,
    );
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Withdraw an expense, reversing its journal entry' })
  async remove(
    @CurrentUser() user: { tenantId: string; id?: string; userId?: string },
    @Param('id') id: string,
  ) {
    return this.expenses.remove(
      user.tenantId,
      id,
      user.id ?? user.userId ?? null,
    );
  }
}
