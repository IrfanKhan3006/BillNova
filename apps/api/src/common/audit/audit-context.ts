import { AsyncLocalStorage } from 'node:async_hooks';

import type { AuditRequestContext } from './audit-record';

/**
 * Who is making the current write, carried out of band.
 *
 * A Prisma client extension sees the query but not the request: it has no way
 * to know which user or tenant triggered it. Threading a context argument
 * through every service call would be exactly the per-module discipline the
 * roadmap rules out, so the request's identity is put in an
 * `AsyncLocalStorage` by `AuditContextInterceptor` and read by the extension.
 *
 * `AsyncLocalStorage` follows `await` boundaries, so a write deep inside a
 * `$transaction` callback still sees the request that started it.
 *
 * Outside a request -- a migration, a seed, `scripts/*.cjs` -- the store is
 * empty and the audit row records a null user. That is accurate rather than
 * convenient: nobody was logged in.
 *
 * See docs/ACCOUNTING_ROADMAP.md section 3 (F4).
 */
const storage = new AsyncLocalStorage<AuditRequestContext>();

/** Runs `fn` with `context` visible to every audited write it performs. */
export function runWithAuditContext<T>(
  context: AuditRequestContext,
  fn: () => T,
): T {
  return storage.run(context, fn);
}

/** The current request's context, or an empty one outside a request. */
export function currentAuditContext(): AuditRequestContext {
  return storage.getStore() ?? {};
}

/**
 * Records who the request turned out to belong to.
 *
 * The scope has to be opened by an Express middleware, which runs before the
 * JWT guard and therefore before `request.user` exists. So the store is created
 * early and empty, and this fills in the identity once the guard has
 * authenticated -- mutating the object the store already holds, which every
 * later read sees because it is the same reference.
 *
 * A no-op outside a request, so scripts can call the services freely.
 */
export function setAuditUser(user: {
  userId?: string | null;
  tenantId?: string | null;
}): void {
  const store = storage.getStore();
  if (!store) return;

  store.userId = user.userId ?? null;
  store.tenantId = user.tenantId ?? null;
}
