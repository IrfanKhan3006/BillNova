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
import { IsBoolean, IsOptional, IsString } from 'class-validator';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { BranchesService } from './branches.service';

class CreateBranchDto {
  @IsString() code: string;
  @IsString() name: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() stateCode?: string;
  @IsOptional() @IsString() warehouseId?: string;
}

class UpdateBranchDto {
  @IsOptional() @IsString() code?: string;
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() warehouseId?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

/**
 * Branches (roadmap Phase 4).
 *
 * ADMIN-only: adding one creates a cost centre and a number series, which
 * decide how every bill raised there is numbered and reported.
 */
@ApiTags('Branches')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
@Controller('branches')
export class BranchesController {
  constructor(private readonly branches: BranchesService) {}

  @Get()
  @ApiOperation({ summary: 'Branches, with what each has billed' })
  async list(
    @CurrentUser() user: { tenantId: string },
    @Query('includeInactive') includeInactive?: string,
  ) {
    return this.branches.list(user.tenantId, includeInactive === 'true');
  }

  @Post()
  @ApiOperation({
    summary: 'Add a branch, with its own numbering and its own cost centre',
  })
  async create(
    @CurrentUser() user: { tenantId: string; id?: string },
    @Body() body: CreateBranchDto,
  ) {
    return this.branches.create(user.tenantId, body, user.id);
  }

  @Post(':id/reopen')
  @ApiOperation({ summary: 'Reopen a closed branch, carrying on its numbering' })
  async reopen(
    @CurrentUser() user: { tenantId: string },
    @Param('id') id: string,
  ) {
    return this.branches.reopen(user.tenantId, id);
  }

  @Patch(':id/default')
  @ApiOperation({ summary: 'Make this the branch new documents default to' })
  async setDefault(
    @CurrentUser() user: { tenantId: string },
    @Param('id') id: string,
  ) {
    return this.branches.setDefault(user.tenantId, id);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Edit one. The code cannot change' })
  async update(
    @CurrentUser() user: { tenantId: string },
    @Param('id') id: string,
    @Body() body: UpdateBranchDto,
  ) {
    return this.branches.update(user.tenantId, id, body);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Close one. Its bills stay attributed to it' })
  async remove(
    @CurrentUser() user: { tenantId: string },
    @Param('id') id: string,
  ) {
    return this.branches.remove(user.tenantId, id);
  }
}
