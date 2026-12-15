import {
  Controller,
  Get,
  Post,
  Body,
  Query,
  Param,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { IsString, IsOptional, IsNumber, IsEnum } from 'class-validator';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PaymentsService } from './payments.service';

enum PaymentMethod {
  CASH = 'CASH',
  BANK_TRANSFER = 'BANK_TRANSFER',
  CARD = 'CARD',
  UPI = 'UPI',
  OTHER = 'OTHER',
}

class RecordPaymentDto {
  @IsString()
  customerId: string;

  @IsOptional()
  @IsString()
  invoiceId?: string;

  /**
   * Rupees off the receivable. Optional ONLY for a receipt against a
   * foreign-currency bill, where it is derived from `foreignAmount` at the
   * bill's own rate -- the two must not be able to disagree.
   */
  @IsOptional()
  @IsNumber()
  amount?: number;

  /** What the customer actually remitted, in the bill's currency. */
  @IsOptional()
  @IsNumber()
  foreignAmount?: number;

  /** Rupees per unit of the bill's currency, on the day the money arrived. */
  @IsOptional()
  @IsNumber()
  exchangeRate?: number;

  /** CBIC | RBI | BANK | MANUAL. See CurrencyService. */
  @IsOptional()
  @IsString()
  rateSource?: string;

  @IsOptional()
  @IsString()
  date?: string;

  @IsOptional()
  @IsEnum(PaymentMethod)
  method?: PaymentMethod;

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

@ApiTags('Payments')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
// Team users record payments too: the controller only lists and creates them,
// so a USER cannot edit or remove anything here.
@Roles(Role.ADMIN, Role.USER)
@Controller('payments')
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Get()
  @ApiOperation({ summary: 'List the full payment history' })
  async list(
    @CurrentUser() user: any,
    @Query('customerId') customerId?: string,
  ) {
    return this.paymentsService.list(user.tenantId, customerId);
  }

  @Get('invoice/:invoiceId')
  @ApiOperation({ summary: 'List every payment against one invoice' })
  async findByInvoice(
    @CurrentUser() user: any,
    @Param('invoiceId') invoiceId: string,
  ) {
    return this.paymentsService.findByInvoice(user.tenantId, invoiceId);
  }

  @Post()
  @ApiOperation({ summary: 'Record a new payment transaction' })
  async create(@CurrentUser() user: any, @Body() dto: RecordPaymentDto) {
    return this.paymentsService.create(user.tenantId, dto);
  }
}
