import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrencyService } from './currency.service';

/**
 * The currency list, for the pickers.
 *
 * No role gate beyond being signed in: it is a static list with nothing of the
 * tenant's in it, and the billing form needs it before anything is chosen.
 */
@ApiTags('Currency')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('currencies')
export class CurrencyController {
  constructor(private readonly currency: CurrencyService) {}

  @Get()
  @ApiOperation({ summary: 'Currencies a document can be raised in' })
  list() {
    return this.currency.list();
  }
}
