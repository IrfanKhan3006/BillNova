import { randomUUID } from 'node:crypto';

import type { NextFunction, Request, Response } from 'express';

import { runWithAuditContext } from './audit-context';

/**
 * Opens the audit context for one HTTP request.
 *
 * This is a middleware rather than a Nest interceptor on purpose. An
 * interceptor builds an RxJS pipeline and returns; the handler runs when that
 * pipeline is subscribed to, which is not guaranteed to be inside the
 * interceptor's own call stack. `AsyncLocalStorage.run` only covers what
 * happens inside its callback, so an interceptor-opened scope can be gone by
 * the time the service writes. A middleware calls `next()` synchronously inside
 * the scope, so the entire downstream chain -- guards, controller, service,
 * `$transaction` -- runs within it.
 *
 * The cost of that ordering is that `request.user` does not exist yet: the JWT
 * guard runs later. So the identity is filled in afterwards by
 * `AuditContextInterceptor` via `setAuditUser`, into the object this created.
 *
 * See docs/ACCOUNTING_ROADMAP.md section 3 (F4).
 */
export function auditContextMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction,
): void {
  runWithAuditContext(
    {
      userId: null,
      tenantId: null,
      // Ties together the several rows one request writes -- an invoice update
      // is a document write plus one per line item.
      requestId:
        (req.headers['x-request-id'] as string | undefined) ?? randomUUID(),
      method: req.method ?? null,
      // Express has not matched a route this early, so the path is recorded
      // and the interceptor upgrades it to the route pattern when it can.
      route: req.originalUrl ?? null,
      ipAddress: req.ip ?? null,
      userAgent: (req.headers['user-agent'] as string | undefined) ?? null,
    },
    () => next(),
  );
}
