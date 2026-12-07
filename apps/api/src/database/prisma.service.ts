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
