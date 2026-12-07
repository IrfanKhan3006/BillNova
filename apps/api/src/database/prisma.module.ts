import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service';

@Global() // Global module configuration
@Module({
  providers: [
    {
      // Every injection of `PrismaService` receives the audited client.
      //
      // Audit coverage has to be attached here rather than inside the service,
      // because `$extends` returns a new client instead of mutating the one it
      // was called on. Doing it in the provider keeps all ~20 services
      // injecting `PrismaService` exactly as before, and means a service added
      // later is audited without its author knowing the mechanism exists --
      // which is the whole point (see docs/ACCOUNTING_ROADMAP.md section 3, F4).
      //
      // The returned proxy forwards `onModuleInit`/`onModuleDestroy` to the
      // underlying client, so connection lifecycle still works.
      provide: PrismaService,
      useFactory: () => new PrismaService().withAuditLog(),
    },
  ],
  exports: [PrismaService],
})
export class PrismaModule {}
