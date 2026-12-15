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
  IsOptional,
  IsNumber,
  IsArray,
  ValidateNested,
  IsBoolean,
  IsDateString,
} from 'class-validator';
import { Type } from 'class-transformer';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PurchasesService } from './purchases.service';

class CreatePurchaseItemDto {
  @IsOptional()
  @IsString()
  productId?: string;

  @IsOptional()
  @IsString()
  name?: string;

  @IsNumber()
  qty: number;

  @IsNumber()
  price: number;

  @IsOptional()
  @IsNumber()
  taxRate?: number;

  @IsOptional()
  @IsNumber()
  discountRate?: number;

  @IsOptional()
  @IsString()
  hsnCode?: string;

  // ─── Inventory dimensions (roadmap Phase 3) ───────────────────────────────
  // Which lot, unit and location this line moves. Without these on the DTO
  // the validation pipe strips them, which is how a column comes to exist and
  // never be written -- the failure mode this codebase has now hit five
  // times.
  @IsOptional()
  @IsString()
  warehouseId?: string;

  @IsOptional()
  @IsString()
  batchNumber?: string;

  @IsOptional()
  @IsString()
  serialNumber?: string;

  @IsOptional()
  @IsDateString()
  expiryDate?: string;
}

class CreatePurchaseInvoiceDto {
  @IsOptional()
  @IsString()
  vendorId?: string;

  @IsOptional()
  @IsString()
  vendorName?: string;

  @IsOptional()
  @IsString()
  vendorGstin?: string;

  @IsOptional()
  @IsString()
  vendorPhone?: string;

  @IsOptional()
  @IsString()
  vendorAddress?: string;

  @IsOptional()
  @IsString()
  vendorBankAccountName?: string;

  @IsOptional()
  @IsString()
  vendorBankAccountNumber?: string;

  @IsOptional()
  @IsString()
  vendorBankIfsc?: string;

  @IsOptional()
  @IsString()
  vendorUpiId?: string;

  @IsOptional()
  @IsString()
  billNumber?: string;

  @IsOptional()
  @IsString()
  date?: string;

  @IsOptional()
  @IsString()
  dueDate?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreatePurchaseItemDto)
  items: CreatePurchaseItemDto[];

  @IsOptional()
  @IsNumber()
  discountAmount?: number;

  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @IsBoolean()
  autoRestock?: boolean;

  /**
   * Whether the GST on this bill can be claimed as input credit.
   *
   * Optional here and defaulted to true in the column, unlike an expense's
   * flag which is mandatory. A purchase bill is goods bought to resell, and
   * credit on stock-in-trade is the ordinary case; an expense is a genuine
   * mix, so there the caller must say.
   */
  @IsOptional()
  @IsBoolean()
  itcEligible?: boolean;

  @IsOptional()
  @IsNumber()
  amountPaid?: number;

  @IsOptional()
  @IsString()
  paymentMethod?: string;

  @IsOptional()
  @IsString()
  paymentReference?: string;

  /**
   * Which bank account the money moved through.
   *
   * Optional. Omitted, a non-cash payment uses the tenant's default account,
   * and a tenant with no accounts posts to the generic Bank ledger exactly as
   * before. Ignored entirely when the method is CASH.
   */
  @IsOptional()
  @IsString()
  bankAccountId?: string;
}

class CreateVendorDto {
  @IsString()
  name: string;

  @IsOptional()
  @IsString()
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

  @IsOptional()
  @IsString()
  stateCode?: string;

  @IsOptional()
  @IsString()
  bankAccountName?: string;

  @IsOptional()
  @IsString()
  bankAccountNumber?: string;

  @IsOptional()
  @IsString()
  bankIfsc?: string;

  @IsOptional()
  @IsString()
  upiId?: string;
}

class UpdateVendorDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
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

  @IsOptional()
  @IsString()
  stateCode?: string;

  @IsOptional()
  @IsString()
  bankAccountName?: string;

  @IsOptional()
  @IsString()
  bankAccountNumber?: string;

  @IsOptional()
  @IsString()
  bankIfsc?: string;

  @IsOptional()
  @IsString()
  upiId?: string;
}

class RecordPurchasePaymentDto {
  @IsString()
  vendorId: string;

  @IsOptional()
  @IsString()
  purchaseInvoiceId?: string;

  @IsNumber()
  amount: number;

  @IsOptional()
  @IsString()
  date?: string;

  @IsOptional()
  @IsString()
  method?: string;

  @IsOptional()
  @IsString()
  referenceNo?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  /**
   * Which bank account the money moved through.
   *
   * Optional. Omitted, a non-cash payment uses the tenant's default account,
   * and a tenant with no accounts posts to the generic Bank ledger exactly as
   * before. Ignored entirely when the method is CASH.
   */
  @IsOptional()
  @IsString()
  bankAccountId?: string;
}

@ApiTags('Purchases')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('purchases')
export class PurchasesController {
  constructor(private readonly purchasesService: PurchasesService) {}

  // ─── Purchase Invoices ──────────────────────────────────────────────────────

  @Get()
  @ApiOperation({ summary: 'List all purchase invoices' })
  async list(
    @CurrentUser() user: any,
    @Query('vendorId') vendorId?: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
  ) {
    return this.purchasesService.list(user.tenantId, vendorId, status, search);
  }

  @Get('vendors')
  @ApiOperation({ summary: 'List all vendors with outstanding balance' })
  async listVendors(
    @CurrentUser() user: any,
    @Query('search') search?: string,
  ) {
    return this.purchasesService.listVendors(user.tenantId, search);
  }

  @Post('vendors')
  @ApiOperation({ summary: 'Create a new vendor' })
  async createVendor(@CurrentUser() user: any, @Body() dto: CreateVendorDto) {
    return this.purchasesService.createVendor(user.tenantId, dto);
  }

  @Roles(Role.ADMIN)
  @Patch('vendors/:id')
  @ApiOperation({ summary: 'Update an existing vendor' })
  async updateVendor(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: UpdateVendorDto,
  ) {
    return this.purchasesService.updateVendor(user.tenantId, id, dto);
  }

  @Roles(Role.ADMIN)
  @Post('payments')
  @ApiOperation({ summary: 'Record a payment made to a vendor' })
  async recordPayment(
    @CurrentUser() user: any,
    @Body() dto: RecordPurchasePaymentDto,
  ) {
    return this.purchasesService.recordPayment(user.tenantId, dto);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a single purchase invoice by ID' })
  async findOne(@CurrentUser() user: any, @Param('id') id: string) {
    return this.purchasesService.findOne(user.tenantId, id);
  }

  @Post()
  @ApiOperation({ summary: 'Record a new purchase invoice/bill' })
  async create(
    @CurrentUser() user: any,
    @Body() dto: CreatePurchaseInvoiceDto,
  ) {
    return this.purchasesService.create(user.tenantId, dto, user.id);
  }

  @Roles(Role.ADMIN)
  @Delete(':id')
  @ApiOperation({ summary: 'Delete or void a purchase invoice' })
  async delete(@CurrentUser() user: any, @Param('id') id: string) {
    return this.purchasesService.delete(user.tenantId, id);
  }
}
