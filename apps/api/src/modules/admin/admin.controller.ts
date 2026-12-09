import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { Role, TenantPlan } from '@prisma/client';
import {
  IsEnum,
  IsBoolean,
  IsOptional,
  IsString,
  MinLength,
  IsNumber,
} from 'class-validator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AdminService } from './admin.service';
import { UpdateInvoiceDto } from '../invoices/invoices.controller';

export class UpdateTenantDto {
  @IsOptional()
  @IsEnum(TenantPlan)
  plan?: TenantPlan;

  @IsOptional()
  @IsString()
  subscriptionStatus?: string;

  @IsOptional()
  @IsString()
  planExpiresAt?: string;

  @IsOptional()
  @IsNumber()
  maxFreeInvoices?: number;

  @IsOptional()
  @IsNumber()
  maxUsers?: number;

  @IsOptional()
  @IsNumber()
  planPrice?: number;

  @IsOptional()
  @IsBoolean()
  upgradeRequested?: boolean;

  @IsOptional()
  @IsBoolean()
  billingEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  productsEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  paymentsEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  reportsEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  purchasesEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  quotationsEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  salesOrdersEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  purchaseOrdersEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  creditNotesEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  debitNotesEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  challansEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  accountingEnabled?: boolean;

  @IsOptional()
  @IsString()
  businessType?: string;

  @IsOptional()
  @IsBoolean()
  trackInventory?: boolean;

  @IsOptional()
  @IsString()
  theme?: string;
}

export class ActivatePlanDto {
  @IsOptional()
  @IsEnum(TenantPlan)
  plan?: TenantPlan;

  @IsOptional()
  @IsNumber()
  durationDays?: number;

  @IsOptional()
  @IsNumber()
  price?: number;
}

export class ResetTrialDto {
  @IsOptional()
  @IsNumber()
  maxFreeInvoices?: number;
}

export class ResetUserPasswordDto {
  @IsString()
  @MinLength(6)
  password: string;
}

@ApiTags('Super Admin Operations')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.SUPER_ADMIN)
@Controller('admin')
export class AdminController {
  constructor(private readonly adminService: AdminService) {}

  @Get('dashboard')
  @ApiOperation({ summary: 'Get platform statistics' })
  async getDashboard() {
    return this.adminService.getDashboardStats();
  }

  @Get('tenants')
  @ApiOperation({ summary: 'List every business' })
  async listTenants() {
    return this.adminService.listTenants();
  }

  @Get('requests')
  @ApiOperation({ summary: 'List businesses that have requested plan activation' })
  async listUpgradeRequests() {
    return this.adminService.listUpgradeRequests();
  }

  @Get('enquiries')
  @ApiOperation({ summary: 'List extra-user enquiries' })
  async listEnquiries() {
    return this.adminService.listEnquiries();
  }

  @Patch('enquiries/:id/done')
  @ApiOperation({ summary: 'Enquiry ko handled (DONE) mark kro' })
  async markEnquiryDone(@Param('id') id: string) {
    return this.adminService.markEnquiryDone(id);
  }

  @Delete('requests/:id')
  @ApiOperation({ summary: 'Dismiss/reject an activation request' })
  async dismissUpgradeRequest(@Param('id') id: string) {
    return this.adminService.dismissUpgradeRequest(id);
  }

  @Patch('tenants/:id')
  @ApiOperation({ summary: 'Kisi business ka plan ya features edit kro' })
  async updateTenant(@Param('id') id: string, @Body() dto: UpdateTenantDto) {
    return this.adminService.updateTenant(id, dto);
  }

  @Get('tenants/:id')
  @ApiOperation({ summary: 'Ek business ki detail: users aur bills ki counts' })
  async getTenantDetail(@Param('id') id: string) {
    return this.adminService.getTenantDetail(id);
  }

  @Get('tenants/:id/invoices')
  @ApiOperation({ summary: 'Kisi specific business ke bills audit kro' })
  async auditInvoices(@Param('id') id: string) {
    return this.adminService.auditTenantInvoices(id);
  }

  @Get('tenants/:id/invoices/:invoiceId')
  @ApiOperation({ summary: 'Get one bill of a business in full' })
  async getTenantInvoice(
    @Param('id') id: string,
    @Param('invoiceId') invoiceId: string,
  ) {
    return this.adminService.getTenantInvoice(id, invoiceId);
  }

  @Patch('tenants/:id/invoices/:invoiceId')
  @ApiOperation({ summary: 'Kisi business ka bill edit kro' })
  async updateTenantInvoice(
    @Param('id') id: string,
    @Param('invoiceId') invoiceId: string,
    @Body() dto: UpdateInvoiceDto,
  ) {
    return this.adminService.updateTenantInvoice(id, invoiceId, dto);
  }

  @Delete('tenants/:id/invoices/:invoiceId')
  @ApiOperation({ summary: 'Kisi business ka bill delete kro' })
  async deleteTenantInvoice(
    @Param('id') id: string,
    @Param('invoiceId') invoiceId: string,
  ) {
    return this.adminService.deleteTenantInvoice(id, invoiceId);
  }

  @Get('recycle-bin')
  @ApiOperation({ summary: 'Deleted bills, business-wise' })
  async listDeletedInvoices() {
    return this.adminService.listDeletedInvoices();
  }

  @Post('tenants/:id/invoices/:invoiceId/restore')
  @ApiOperation({ summary: 'Deleted bill wapas restore kro' })
  async restoreTenantInvoice(
    @Param('id') id: string,
    @Param('invoiceId') invoiceId: string,
  ) {
    return this.adminService.restoreTenantInvoice(id, invoiceId);
  }

  @Post('tenants/:id/activate-plan')
  @ApiOperation({ summary: 'Super Admin: Business ka plan instantly activate kro (e.g. Basic ₹3,000/yr)' })
  async activatePlan(
    @Param('id') id: string,
    @Body() dto: ActivatePlanDto,
  ) {
    return this.adminService.activateTenantPlan(id, dto);
  }

  @Post('tenants/:id/reset-trial')
  @ApiOperation({ summary: 'Super Admin: Business ka trial reset ya custom free bills grant kro' })
  async resetTrial(
    @Param('id') id: string,
    @Body() dto: ResetTrialDto,
  ) {
    return this.adminService.resetTenantTrial(id, dto);
  }

  @Delete('tenants/:id')
  @ApiOperation({ summary: 'Kisi business ko suspend/activate kro' })
  async suspendTenant(@Param('id') id: string) {
    return this.adminService.suspendTenant(id);
  }

  @Delete('tenants/:id/permanent')
  @ApiOperation({ summary: 'Soft delete a business so its email can register again' })
  async deleteTenant(@Param('id') id: string) {
    return this.adminService.softDeleteTenant(id);
  }

  @Get('recycle-bin/businesses')
  @ApiOperation({ summary: 'Deleted businesses ki list' })
  async listDeletedTenants() {
    return this.adminService.listDeletedTenants();
  }

  @Post('tenants/:id/restore')
  @ApiOperation({ summary: 'Deleted business wapas restore kro' })
  async restoreTenant(@Param('id') id: string) {
    return this.adminService.restoreTenant(id);
  }

  @Post('users/:id/password-reset-link')
  @ApiOperation({
    summary:
      'Super Admin: create a one-time link the business uses to set its own new password',
  })
  async createPasswordResetLink(
    @Param('id') id: string,
    @CurrentUser() admin: any,
  ) {
    return this.adminService.createPasswordResetLink(id, admin?.id);
  }

  @Patch('users/:id/password')
  @ApiOperation({ summary: 'Kisi user ka password change/reset kro' })
  async resetPassword(
    @Param('id') id: string,
    @Body() dto: ResetUserPasswordDto,
  ) {
    return this.adminService.changeUserPassword(id, dto.password);
  }
}
