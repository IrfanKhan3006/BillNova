import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { currentAuditContext } from './audit-context';
import {
  AuditRecord,
  buildAuditRecord,
  isAuditedModel,
  isAuditedOperation,
} from './audit-record';

/**
 * Automatic audit coverage, as a Prisma client extension.
 *
 * WHY A CLIENT EXTENSION
 * The roadmap is explicit that per-module logging is the wrong answer: a module
 * added next year would simply not log, and nothing would fail. Putting the
 * hook at the client means every `prisma.*` write in the application is covered
 * without a single service knowing about it.
 *
 * It is `$extends` rather than `$use` because `$use` no longer exists -- it was
 * removed from the client, and Prisma 6.19's generated client exposes only
 * `$extends`. There was no choice to make.
 *
 * WHAT THIS DOES NOT CAPTURE -- read this before trusting the trail
 *
 *   1. Raw SQL. `$queryRaw`, `$executeRaw` and `$queryRawUnsafe` arrive with no
 *      model, so there is nothing to attribute and no row to snapshot. Anything
 *      written that way is invisible here.
 *   2. Anything that does not go through this client: `psql`, a migration, a
 *      Neon console edit, another deployment of the API. Database-level
 *      triggers would be the only way to catch those.
 *   3. Per-row detail on bulk writes. `createMany`, `updateMany` and
 *      `deleteMany` return a count, not rows, so one row is logged for the
 *      operation with a null `entityId`, no `before` and no `changes`. Invoice
 *      line items are replaced with `deleteMany` + `createMany` on update, so a
 *      line-level diff is exactly what is missing. Making it per-row would mean
 *      reading every affected row first on every bulk write.
 *   4. Nested writes. `invoice.create({ data: { items: { create: [...] } } })`
 *      is one query event, so the items are not separate rows -- they appear
 *      inside the invoice's `after` snapshot only.
 *   5. Changes that were rolled back. The audit row is written on the base
 *      client, outside the caller's `$transaction`, so if that transaction
 *      later fails the log keeps a record of a change that never persisted.
 *      Writing it inside the transaction would need the `tx` handle, which an
 *      extension is not given. The trail therefore over-reports rather than
 *      under-reports, which is the safer direction but is not nothing.
 *   6. Reads. Who *looked* at a customer's data is not recorded.
 *
 * COST
 * Every single-record `update`, `delete` and `upsert` costs one extra read, to
 * snapshot `before`. At this product's volume (139 invoices all time) that is
 * irrelevant; at a thousand writes a second it would not be.
 *
 * FAILURE MODE
 * A failure to write the audit row is logged and swallowed. A business write
 * that already succeeded must not be turned into a 500 because its log entry
 * failed -- but it does mean the trail can have holes that only the API logs
 * show. If the trail is ever made a compliance requirement, this is the line to
 * revisit.
 *
 * See docs/ACCOUNTING_ROADMAP.md section 3 (F4).
 */

const logger = new Logger('AuditLog');

/** Just enough of the client for the writer; keeps this testable with a fake. */
export interface AuditWriterClient {
  auditLog: { create(args: { data: AuditRecord }): Promise<unknown> };
  [model: string]: unknown;
}

/**
 * Reads the row a single-record write is about to change, for the `before`
 * snapshot. Returns null when there is nothing to read or the read fails --
 * a missing `before` is a worse record than none at all, never a failed write.
 */
export async function readBefore(
  client: AuditWriterClient,
  model: string,
  operation: string,
  args: unknown,
): Promise<unknown> {
  if (operation !== 'update' && operation !== 'delete' && operation !== 'upsert') {
    return null;
  }

  const where = (args as { where?: unknown } | null)?.where;
  if (!where) return null;

  // Prisma's model property is the model name with a leading lowercase letter.
  const delegate = client[model.charAt(0).toLowerCase() + model.slice(1)] as
    | { findFirst(args: { where: unknown }): Promise<unknown> }
    | undefined;

  if (!delegate?.findFirst) return null;

  try {
    return await delegate.findFirst({ where });
  } catch {
    return null;
  }
}

/**
 * Builds the extension.
 *
 * `writer` must be the *unextended* client: writing the audit row through the
 * extended one would re-enter this hook. (`AuditLog` is also on the
 * never-audited list, so a mistake there would not recurse forever, but it
 * would still write a row about a row.)
 */
export function createAuditExtension(writer: AuditWriterClient) {
  return Prisma.defineExtension({
    name: 'billnova-audit-log',
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          if (!isAuditedOperation(operation) || !isAuditedModel(model)) {
            return query(args);
          }

          const before = await readBefore(writer, model, operation, args);
          const result = await query(args);

          const record = buildAuditRecord({
            model,
            operation,
            args,
            result,
            before,
            context: currentAuditContext(),
          });

          try {
            await writer.auditLog.create({ data: record });
          } catch (error) {
            logger.error(
              `Failed to write audit row for ${record.action} ${record.entityType} ${record.entityId ?? '(bulk)'}`,
              error instanceof Error ? error.stack : String(error),
            );
          }

          return result;
        },
      },
    },
  });
}
