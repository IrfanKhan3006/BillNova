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
  IsBoolean,
  IsArray,
  ValidateNested,
  MinLength,
  MaxLength,
  IsDateString,
} from 'class-validator';
import { Type } from 'class-transformer';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '@prisma/client';
import { JwtAuthGuard, Public } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { InvoicesService } from './invoices.service';

export class CreateInvoiceItemDto {
  @IsOptional()
  @IsString()
  productId?: string;

  @IsOptional()
  @IsString()
  name?: string;

  @IsNumber()
  qty: number;

  @IsOptional()
  @IsNumber()
  price?: number;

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

/** Why a bill was cancelled — kept on the record for whoever reads it later. */
class CancelInvoiceDto {
  @IsString()
  @MinLength(3, { message: 'Write a short reason for cancelling this bill.' })
  @MaxLength(500)
  reason: string;
}

class CreateInvoiceDto {
  @IsString()
  customerId: string;

  /**
   * Which shop raised this bill. Omitted means the business's default branch,
   * or nothing at all for a business with no branches.
   *
   * It has to be declared here even though the service only reads
   * `data.branchId`: `ValidationPipe({ whitelist: true })` strips any property
   * no DTO declares, so an undeclared field arrives as undefined and the bill
   * is quietly attributed to the default branch instead.
   */
  @IsOptional()
  @IsString()
  branchId?: string;

  /**
   * The currency this bill is agreed in, and the rate it is recorded at.
   *
   * Omitted means INR, which is every bill ever written. The line prices sent
   * with a foreign bill are in that currency; every column stored is in
   * rupees, converted per line at this rate.
   *
   * Declared here because `ValidationPipe({ whitelist: true })` strips what no
   * DTO declares -- an undeclared `currency` would arrive as undefined and the
   * export bill would be silently recorded as a rupee bill at a rate of 1,
   * which is the worst available outcome: it ties, and it is wrong by a factor
   * of eighty-three.
   */
  @IsOptional()
  @IsString()
  currency?: string;

  @IsOptional()
  @IsNumber()
  exchangeRate?: number;

  @IsOptional()
  @IsString()
  rateSource?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateInvoiceItemDto)
  items: CreateInvoiceItemDto[];

  @IsOptional()
  @IsString()
  date?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsNumber()
  discountAmount?: number;

  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @IsNumber()
  amountPaid?: number;

  @IsOptional()
  @IsNumber()
  advanceAmount?: number;

  @IsOptional()
  @IsBoolean()
  isAdvance?: boolean;

  @IsOptional()
  @IsString()
  paymentMethod?: string;

  @IsOptional()
  @IsString()
  paymentReference?: string;

  @IsOptional()
  @IsString()
  paymentNotes?: string;

  // e-Invoice fields
  @IsOptional()
  @IsString()
  irn?: string;

  @IsOptional()
  @IsString()
  ackNo?: string;

  @IsOptional()
  @IsString()
  ackDate?: string;

  // Clinic details (only sent by tenants whose businessType is CLINIC)
  @IsOptional()
  @IsString()
  doctorName?: string;

  @IsOptional()
  @IsString()
  diagnosis?: string;

  // Consignee details
  @IsOptional()
  @IsString()
  consigneeName?: string;

  @IsOptional()
  @IsString()
  consigneeAddress?: string;

  @IsOptional()
  @IsString()
  consigneeGstin?: string;

  @IsOptional()
  @IsString()
  consigneeState?: string;

  // Dispatch details
  @IsOptional()
  @IsString()
  deliveryNote?: string;

  @IsOptional()
  @IsString()
  deliveryNoteDate?: string;

  @IsOptional()
  @IsString()
  paymentTerms?: string;

  @IsOptional()
  @IsString()
  supplierRef?: string;

  @IsOptional()
  @IsString()
  otherReferences?: string;

  @IsOptional()
  @IsString()
  buyersOrderNo?: string;

  @IsOptional()
  @IsString()
  buyersOrderDate?: string;

  @IsOptional()
  @IsString()
  despatchDocNo?: string;

  @IsOptional()
  @IsString()
  despatchedThrough?: string;

  @IsOptional()
  @IsString()
  destination?: string;

  @IsOptional()
  @IsString()
  termsOfDelivery?: string;

  @IsOptional()
  @IsString()
  vehicleNumber?: string;
}

export class UpdateInvoiceDto {
  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsString()
  date?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateInvoiceItemDto)
  items?: CreateInvoiceItemDto[];

  @IsOptional()
  @IsNumber()
  newAdvanceAmount?: number;

  @IsOptional()
  @IsString()
  advanceDate?: string;

  @IsOptional()
  @IsString()
  advanceMethod?: string;

  @IsOptional()
  @IsString()
  advanceReference?: string;

  @IsOptional()
  @IsString()
  advanceNotes?: string;
}

@ApiTags('Invoices')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('invoices')
export class InvoicesController {
  constructor(private readonly invoicesService: InvoicesService) {}

  @Get()
  @ApiOperation({ summary: 'List every invoice' })
  async list(
    @CurrentUser() user: any,
    @Query('customerId') customerId?: string,
    @Query('status') status?: string,
    @Query('isAdvance') isAdvance?: string,
    @Query('search') search?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const isAdv = isAdvance !== undefined ? isAdvance === 'true' : undefined;
    return this.invoicesService.list(user.tenantId, customerId, status, isAdv, {
      search,
      from,
      to,
    });
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get one invoice in full' })
  async findOne(@CurrentUser() user: any, @Param('id') id: string) {
    return this.invoicesService.findOne(user.tenantId, id);
  }

  @Get(':id/share')
  @ApiOperation({
    summary: 'Get the public share token used in the WhatsApp bill link',
  })
  async share(@CurrentUser() user: any, @Param('id') id: string) {
    return this.invoicesService.ensureShareToken(user.tenantId, id);
  }

  @Post()
  @ApiOperation({
    summary: 'Generate a new invoice with dynamic GST calculation',
  })
  async create(@CurrentUser() user: any, @Body() dto: CreateInvoiceDto) {
    return this.invoicesService.create(user.tenantId, dto, user.id);
  }

  @Roles(Role.ADMIN)
  @Patch(':id')
  @ApiOperation({ summary: 'Update invoice payment status' })
  async update(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: UpdateInvoiceDto,
  ) {
    return this.invoicesService.update(user.tenantId, id, dto);
  }

  @Roles(Role.ADMIN)
  @Patch(':id/cancel')
  @ApiOperation({ summary: 'Cancel a bill, keeping its number on record' })
  async cancel(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: CancelInvoiceDto,
  ) {
    return this.invoicesService.cancel(user.tenantId, id, dto.reason);
  }

  @Roles(Role.ADMIN)
  @Delete(':id')
  @ApiOperation({ summary: 'Delete an invoice' })
  async remove(@CurrentUser() user: any, @Param('id') id: string) {
    return this.invoicesService.remove(user.tenantId, id);
  }
}

@ApiTags('Public Bill')
@Public()
@Controller('public/bills')
export class PublicBillsController {
  constructor(private readonly invoicesService: InvoicesService) {}

  @Get(':token')
  @ApiOperation({ summary: 'View a bill via its public share link (no login)' })
  async findByToken(@Param('token') token: string) {
    return this.invoicesService.findByShareToken(token);
  }
}
