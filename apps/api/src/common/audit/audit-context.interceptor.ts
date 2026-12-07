import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';

import { currentAuditContext, setAuditUser } from './audit-context';

/**
 * Names the user behind the current request in the audit context.
 *
 * `auditContextMiddleware` opens the context before the JWT guard runs, so it
 * cannot know who is calling. This interceptor runs after the guards, when
 * `request.user` exists, and fills the identity into the context the middleware
 * already created.
 *
 * It writes nothing itself. Without it, audit rows are still written -- they
 * just carry a null user, falling back to the tenant on the row.
 *
 * See docs/ACCOUNTING_ROADMAP.md section 3 (F4).
 */
@Injectable()
export class AuditContextInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() === 'http') {
      const request = context.switchToHttp().getRequest();
      const user = request?.user as
        | { id?: string; tenantId?: string | null }
        | undefined;

      setAuditUser({
        userId: user?.id ?? null,
        tenantId: user?.tenantId ?? null,
      });

      // Now that Express has matched a route, record the pattern
      // (`/api/v1/invoices/:id`) rather than the filled-in URL, so rows group
      // by endpoint instead of by id.
      const routePath = request?.route?.path as string | undefined;
      if (routePath) currentAuditContext().route = routePath;
    }

    return next.handle();
  }
}
