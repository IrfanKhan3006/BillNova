import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { IsBoolean, IsIn, IsOptional, IsString } from 'class-validator';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { BankAccountsService } from './bank-accounts.service';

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
@Controller('banking/accounts')
export class BankingController {
  constructor(private readonly accounts: BankAccountsService) {}

  @Get()
  @ApiOperation({ summary: 'Bank accounts, with balances read from the journal' })
  async list(@CurrentUser() user: { tenantId: string }) {
    return this.accounts.list(user.tenantId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'One bank account' })
  async get(
    @CurrentUser() user: { tenantId: string },
    @Param('id') id: string,
  ) {
    return this.accounts.get(user.tenantId, id);
  }

  @Post()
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

  @Patch(':id')
  @ApiOperation({ summary: 'Update a bank account' })
  async update(
    @CurrentUser() user: { tenantId: string },
    @Param('id') id: string,
    @Body() dto: UpdateBankAccountDto,
  ) {
    return this.accounts.update(user.tenantId, id, dto);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Close a bank account that has no entries' })
  async remove(
    @CurrentUser() user: { tenantId: string },
    @Param('id') id: string,
  ) {
    return this.accounts.remove(user.tenantId, id);
  }
}
