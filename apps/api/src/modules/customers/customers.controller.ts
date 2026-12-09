import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import {
  IsString,
  IsEmail,
  IsOptional,
  IsNumber,
  IsInt,
  IsIn,
  Min,
  Max,
} from 'class-validator';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CustomersService } from './customers.service';

class CreateCustomerDto {
  @IsString()
  name: string;

  @IsOptional()
  @IsEmail()
  email?: string;

  @IsOptional()
  @IsString()
  phone?: string;

  @IsOptional()
  @IsString()
  address?: string;

  @IsOptional()
  @IsString()
  gstin?: string;

  /**
   * The GST state code, which is the place of supply. Validated against the
   * state master in the service, not here: a two-character @Length check
   * accepts "AB" and that is exactly how a wrong state code gets stored.
   */
  @IsOptional()
  @IsString()
  stateCode?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(150)
  age?: number;

  @IsOptional()
  @IsIn(['MALE', 'FEMALE', 'OTHER'])
  gender?: string;

  @IsOptional()
  @IsNumber()
  outstandingBalance?: number;
}

class UpdateCustomerDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsEmail()
  email?: string;

  @IsOptional()
  @IsString()
  phone?: string;

  @IsOptional()
  @IsString()
  address?: string;

  @IsOptional()
  @IsString()
  gstin?: string;

  /**
   * The GST state code, which is the place of supply. Validated against the
   * state master in the service, not here: a two-character @Length check
   * accepts "AB" and that is exactly how a wrong state code gets stored.
   */
  @IsOptional()
  @IsString()
  stateCode?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(150)
  age?: number;

  @IsOptional()
  @IsIn(['MALE', 'FEMALE', 'OTHER'])
  gender?: string;

  @IsOptional()
  @IsNumber()
  outstandingBalance?: number;
}

class CustomerCommentDto {
  @IsString()
  body: string;
}

@ApiTags('Customers')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('customers')
export class CustomersController {
  constructor(private readonly customersService: CustomersService) {}

  @Get()
  @ApiOperation({ summary: 'List every customer' })
  async list(@CurrentUser() user: any, @Query('search') search?: string) {
    return this.customersService.list(user.tenantId, search);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a single customer' })
  async findOne(@CurrentUser() user: any, @Param('id') id: string) {
    return this.customersService.findOne(user.tenantId, id);
  }

  @Post()
  @ApiOperation({ summary: 'Add a new customer' })
  async create(@CurrentUser() user: any, @Body() dto: CreateCustomerDto) {
    return this.customersService.create(user.tenantId, dto);
  }

  @Roles(Role.ADMIN)
  @Patch(':id')
  @ApiOperation({ summary: 'Update customer details' })
  async update(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: UpdateCustomerDto,
  ) {
    return this.customersService.update(user.tenantId, id, dto);
  }

  @Roles(Role.ADMIN)
  @Delete(':id')
  @ApiOperation({ summary: 'Delete a customer' })
  async remove(@CurrentUser() user: any, @Param('id') id: string) {
    return this.customersService.remove(user.tenantId, id);
  }

  @Get(':id/comments')
  @ApiOperation({ summary: 'List the comments on a customer, newest first' })
  async listComments(@CurrentUser() user: any, @Param('id') id: string) {
    return this.customersService.listComments(user.tenantId, id);
  }

  @Post(':id/comments')
  @ApiOperation({ summary: 'Add a comment to a customer' })
  async addComment(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: CustomerCommentDto,
  ) {
    return this.customersService.addComment(
      user.tenantId,
      id,
      dto.body,
      user.id,
    );
  }

  @Delete(':id/comments/:commentId')
  @ApiOperation({ summary: 'Delete a comment' })
  async removeComment(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('commentId') commentId: string,
  ) {
    return this.customersService.removeComment(user.tenantId, id, commentId);
  }

  @Get(':id/ledger')
  @ApiOperation({
    summary: 'Get the full ledger for a customer',
  })
  async getLedger(@CurrentUser() user: any, @Param('id') id: string) {
    return this.customersService.getLedger(user.tenantId, id);
  }
}
