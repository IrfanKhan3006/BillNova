import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

import {
  AuditWriterClient,
  createAuditExtension,
} from '../common/audit/audit-prisma.extension';

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  constructor() {
    super({
      log:
        process.env.NODE_ENV === 'development'
          ? ['query', 'warn', 'error']
          : ['error'],

      /**
       * WHY THE DEFAULT 5s TRANSACTION TIMEOUT IS NOT ENOUGH HERE
       *
       * Prisma allows an interactive transaction 5000 ms and 2000 ms to wait
       * for a connection. Those are defaults chosen for an app sitting next to
       * its database. This one is not: the API runs on Hostinger and the
       * database is Neon, reached through a pooler, so every statement in a
       * transaction pays a round trip measured in tens of milliseconds.
       *
       * A document save is not one statement. Saving an invoice writes the
       * header, its lines, the stock moves, the voucher, the journal entry and
       * its lines, having first read the tenant, the customer, the products,
       * the chart of accounts and the posting map -- sequentially, because each
       * step needs the last one's ids. Measured on dev, that transaction takes
       * 3-4 seconds. It was fitting inside 5000 ms with no margin worth the
       * name, and the first invoice of a newly accounting-enabled tenant, which
       * also seeds the chart, measured 5854 ms and failed.
       *
       * Prisma's failure mode makes a near miss expensive: P2028 aborts the
       * transaction, not the statement. So the document is not saved, and
       * `postDocumentSoftly` -- whose whole purpose is to let a posting failure
       * pass without losing the document -- cannot help, because by the time it
       * catches the error the transaction it would commit the document in is
       * already dead. A slow ledger write therefore loses the invoice.
       *
       * Raising the ceiling does not make anything slower; it stops a save that
       * is merely slow from being discarded. The timeout still exists to catch
       * a transaction that is genuinely stuck, which is what it is for.
       */
      transactionOptions: {
        timeout: 20_000,
        maxWait: 10_000,
      },
    });
  }

  async onModuleInit() {
    await this.$connect();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }

  /**
   * Returns this client with automatic audit logging attached (Phase 0 / F4).
   *
   * `$extends` does not mutate the client -- it returns a new proxy -- so the
   * audited client has to be built once and handed to the injector in place of
   * the plain one. `PrismaModule` does that, which is why every service keeps
   * injecting `PrismaService` and gets audit coverage without changing a line.
   *
   * `this` is passed as the writer deliberately: the audit row is written
   * through the *unextended* client, so writing it does not re-enter the hook.
   *
   * The cast is the price of the pattern. The proxy carries every method of
   * `PrismaService`, and the extension adds no new ones, so the type is
   * accurate at runtime even though TypeScript cannot see through
   * `$extends`'s return type.
   *
   * See docs/ACCOUNTING_ROADMAP.md section 3 (F4).
   */
  withAuditLog(): PrismaService {
    return this.$extends(
      createAuditExtension(this as unknown as AuditWriterClient),
    ) as unknown as PrismaService;
  }
}
