import { Global, Module } from '@nestjs/common';

import { CurrencyController } from './currency.controller';
import { CurrencyService } from './currency.service';

/**
 * Global, because the currency gate belongs on every document path and
 * importing it into each one would be eight identical edits with one of them
 * eventually forgotten. The service holds no state and touches no database.
 */
@Global()
@Module({
  controllers: [CurrencyController],
  providers: [CurrencyService],
  exports: [CurrencyService],
})
export class CurrencyModule {}
