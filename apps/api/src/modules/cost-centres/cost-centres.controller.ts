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
  IsNumber,
  IsOptional,
  IsString,
} from 'class-validator';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { CostCentreReportsService } from './cost-centre-reports.service';
import { CostCentresService } from './cost-centres.service';

class CreateCostCentreDto {
  @IsOptional() @IsString() code?: string;
  @IsString() name: string;
  @IsOptional() @IsString() parentId?: string;
  @IsOptional() @IsString() description?: string;
}

class UpdateCostCentreDto {
  @IsOptional() @IsString() code?: string;
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsString() parentId?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

class CreateBudgetDto {
  @IsOptional() @IsString() ledgerId?: string;
  @IsOptional() @IsString() costCentreId?: string;
  @IsDateString() periodStart: string;
  @IsDateString() periodEnd: string;
  @IsNumber() amount: number;
  @IsOptional() @IsString() notes?: string;
}

/**
 * Cost centres and budgets (roadmap Phase 3).
 *
 * ADMIN-only. Not gated on `accountingEnabled`: a cost centre is a label on
 * the tenant's own entries and involves no accounting judgement about the
 * chart. The budget report reads the journal, which a tenant with accounting
 * switched off has little of — that makes the report empty, not wrong.
 */
@ApiTags('Cost centres')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
@Controller('cost-centres')
export class CostCentresController {
  constructor(
    private readonly centres: CostCentresService,
    private readonly reports: CostCentreReportsService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Cost centres, with what each has taken' })
  async list(
    @CurrentUser() user: { tenantId: string },
    @Query('includeInactive') includeInactive?: string,
  ) {
    return this.centres.list(user.tenantId, includeInactive === 'true');
  }

  @Get('performance')
  @ApiOperation({
    summary: 'Income and expenditure per centre, with untagged activity stated',
  })
  async performance(
    @CurrentUser() user: { tenantId: string },
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.reports.performance(user.tenantId, { from, to });
  }

  @Get('budgets')
  @ApiOperation({ summary: 'Budget against actual, paced by the period elapsed' })
  async budgets(
    @CurrentUser() user: { tenantId: string },
    @Query('asOn') asOn?: string,
  ) {
    return this.reports.budgets(user.tenantId, asOn);
  }

  @Post('budgets')
  @ApiOperation({ summary: 'Set a budget for a head and a period' })
  async createBudget(
    @CurrentUser() user: { tenantId: string; id?: string },
    @Body() body: CreateBudgetDto,
  ) {
    return this.reports.createBudget(user.tenantId, body, user.id);
  }

  @Post()
  @ApiOperation({ summary: 'Add a cost centre' })
  async create(
    @CurrentUser() user: { tenantId: string; id?: string },
    @Body() body: CreateCostCentreDto,
  ) {
    return this.centres.create(user.tenantId, body, user.id);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Rename or re-parent one. The code cannot change' })
  async update(
    @CurrentUser() user: { tenantId: string },
    @Param('id') id: string,
    @Body() body: UpdateCostCentreDto,
  ) {
    return this.centres.update(user.tenantId, id, body);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Retire one. Its entries stay tagged' })
  async remove(
    @CurrentUser() user: { tenantId: string },
    @Param('id') id: string,
  ) {
    return this.centres.remove(user.tenantId, id);
  }
}
