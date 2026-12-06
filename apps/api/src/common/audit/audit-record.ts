import { plain } from '@billnova/billing-engine';

/**
 * Turning one Prisma write into one audit row -- the pure part.
 *
 * Kept free of Prisma, Nest and any I/O so the record shape can be asserted in
 * a unit test without a database. The extension in `audit-prisma.extension.ts`
 * does the I/O and calls in here for the decisions.
 *
 * See docs/ACCOUNTING_ROADMAP.md section 3 (F4).
 */

/** The write operations an audit row is produced for. Reads are passed through. */
export const AUDITED_OPERATIONS = [
  'create',
  'createMany',
  'createManyAndReturn',
  'update',
  'updateMany',
  'updateManyAndReturn',
  'upsert',
  'delete',
  'deleteMany',
] as const;

export type AuditedOperation = (typeof AUDITED_OPERATIONS)[number];

/**
 * Models never audited.
 *
 *   - `AuditLog` itself: the log is append-only, and logging the log would
 *     recurse. (The writer also uses the unextended client, so this is belt
 *     and braces.)
 *   - Credential and one-time-code tables: every row is a secret, they churn on
 *     every login, and auditing them would both leak hashes and bury the
 *     document history that the trail exists for under noise.
 */
export const UNAUDITED_MODELS = new Set<string>([
  'AuditLog',
  'RefreshToken',
  'PasswordResetToken',
  'EmailOtp',
]);

/**
 * Field names whose value is replaced with a marker in any snapshot.
 *
 * Matched as a lowercase substring, so `passwordHash` and `codeHash` are both
 * caught. A snapshot is a copy of a row sitting in a table that people will
 * read; a password hash or a bearer token does not belong in it. `shareToken`
 * on an invoice is caught too, deliberately -- it is the secret in a public
 * bill link.
 */
const REDACTED_FIELD_PATTERNS = [
  'password',
  'token',
  'secret',
  'hash',
  'otp',
];

/** What a redacted value is replaced with, so a reader sees that it existed. */
export const REDACTED = '[redacted]';

export interface AuditRequestContext {
  tenantId?: string | null;
  userId?: string | null;
  requestId?: string | null;
  method?: string | null;
  route?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
}

/** The row written to `audit_logs`. */
export interface AuditRecord {
  tenantId: string | null;
  userId: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
  before: unknown;
  after: unknown;
  changes: unknown;
  requestId: string | null;
  method: string | null;
  route: string | null;
  ipAddress: string | null;
  userAgent: string | null;
}

export function isAuditedOperation(operation: string): boolean {
  return (AUDITED_OPERATIONS as readonly string[]).includes(operation);
}

export function isAuditedModel(model: string | undefined): boolean {
  // `model` is undefined for raw queries and `$runCommandRaw`, which this
  // mechanism cannot see into at all. See the note in audit-prisma.extension.ts.
  return model !== undefined && !UNAUDITED_MODELS.has(model);
}

function shouldRedact(field: string): boolean {
  const lower = field.toLowerCase();
  return REDACTED_FIELD_PATTERNS.some((pattern) => lower.includes(pattern));
}

/**
 * A JSON-safe copy of a row: `Decimal` becomes a number (amounts are 2dp and
 * well inside exact double range, and nothing here is used for arithmetic),
 * relations and other nested objects are kept, and secret fields are redacted.
 */
export function snapshot(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined || typeof value !== 'object') {
    return null;
  }

  const converted = plain(value) as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  for (const [key, raw] of Object.entries(converted)) {
    out[key] = shouldRedact(key) ? REDACTED : raw;
  }

  return out;
}

/**
 * The fields that actually changed, as `{ from, to }`.
 *
 * This is the part a reviewer reads -- "amountDue went from 1180 to 0" -- and
 * the reason the full before/after snapshots can be skimmed. Only keys present
 * in `after` are compared; Prisma returns the whole row, so a key missing there
 * means it was not selected rather than removed.
 */
export function diffSnapshots(
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
): Record<string, { from: unknown; to: unknown }> | null {
  if (!before || !after) return null;

  const changes: Record<string, { from: unknown; to: unknown }> = {};

  for (const [key, to] of Object.entries(after)) {
    const from = before[key];
    // Structural comparison: values here are already JSON-safe, and Date
    // instances compare correctly once serialised.
    if (JSON.stringify(from ?? null) !== JSON.stringify(to ?? null)) {
      changes[key] = { from, to };
    }
  }

  return Object.keys(changes).length > 0 ? changes : null;
}

/**
 * The action recorded for a write.
 *
 * Soft deletes are the reason this is not a straight mapping: `remove()` on an
 * invoice is a Prisma `update` that sets `deletedAt`, and recording that as a
 * plain UPDATE would hide every deletion in the product behind the most common
 * action there is. `restore()` is the mirror image.
 */
export function deriveAction(
  operation: string,
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
): string {
  switch (operation) {
    case 'create':
    case 'createMany':
    case 'createManyAndReturn':
      return 'CREATE';

    case 'delete':
    case 'deleteMany':
      return 'DELETE';

    case 'upsert':
      return 'UPSERT';

    default: {
      const wasDeleted = before ? before.deletedAt != null : null;
      const isDeleted = after ? after.deletedAt != null : null;

      if (isDeleted === true && wasDeleted !== true) return 'SOFT_DELETE';
      if (isDeleted === false && wasDeleted === true) return 'RESTORE';

      return 'UPDATE';
    }
  }
}

/**
 * Pulls the record's own id out of the write's result, falling back to a
 * literal id in the `where` clause.
 *
 * Null for `createMany`/`updateMany`/`deleteMany`, which return only a count --
 * see the honest list of limitations in audit-prisma.extension.ts.
 */
export function deriveEntityId(
  result: unknown,
  args: unknown,
): string | null {
  const fromResult = (result as { id?: unknown } | null)?.id;
  if (typeof fromResult === 'string') return fromResult;

  const where = (args as { where?: { id?: unknown } } | null)?.where;
  if (typeof where?.id === 'string') return where.id;

  return null;
}

/**
 * Pulls the tenant out of the row itself when the request context has none --
 * the case for a script or a backfill, where there is no logged-in user but the
 * row still belongs to a tenant.
 */
export function deriveTenantId(
  context: AuditRequestContext,
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
): string | null {
  if (context.tenantId) return context.tenantId;

  const fromRow = after?.tenantId ?? before?.tenantId;
  return typeof fromRow === 'string' ? fromRow : null;
}

/** Assembles the row to insert. Pure: everything it needs is an argument. */
export function buildAuditRecord(input: {
  model: string;
  operation: string;
  args: unknown;
  result: unknown;
  before: unknown;
  context: AuditRequestContext;
}): AuditRecord {
  const before = snapshot(input.before);
  const after = snapshot(input.result);

  return {
    tenantId: deriveTenantId(input.context, before, after),
    userId: input.context.userId ?? null,
    action: deriveAction(input.operation, before, after),
    entityType: input.model,
    entityId: deriveEntityId(input.result, input.args),
    before,
    after,
    changes: diffSnapshots(before, after),
    requestId: input.context.requestId ?? null,
    method: input.context.method ?? null,
    route: input.context.route ?? null,
    ipAddress: input.context.ipAddress ?? null,
    userAgent: input.context.userAgent ?? null,
  };
}
