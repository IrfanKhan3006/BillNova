import {
  DEFAULT_PADDING,
  DEFAULT_SEPARATOR,
  NumberedDocumentType,
  formatDocumentNumber,
} from '@billnova/billing-engine';

/**
 * Document number allocation against `number_series`.
 *
 * WHY RAW SQL
 * The previous scheme read a counter, counted the rows, took the higher of the
 * two and wrote the counter back. Two requests arriving together both read the
 * same counter and both got the same number -- the `while (collision)` loop
 * after it papered over the symptom by walking forward, but only because both
 * requests then raced on an insert and one lost. This does the whole thing in
 * one statement:
 *
 *   UPDATE ... SET "nextNumber" = "nextNumber" + 1 ... RETURNING "nextNumber" - 1
 *
 * Postgres takes a row lock for the duration of the UPDATE, so two concurrent
 * callers are serialised and get consecutive numbers. There is no window
 * between the read and the write because there is no read.
 *
 * WHY IT CAN RETURN NULL
 * A tenant with no row for the document type is not an error: it has not been
 * seeded yet. `allocateFromSeries` returns null and the caller keeps using the
 * tenant-column counters, so this is inert until `seed-number-series.cjs` has
 * run. That is what makes the switchover safe for the 17 live tenants.
 *
 * GAPS ARE DELIBERATE
 * The number is consumed when it is allocated. If the surrounding transaction
 * rolls back, the counter still advances -- Postgres does not roll back a
 * sequence-like increment that another transaction may already have read past.
 * A gap in the series is a cosmetic problem; two documents sharing a number is
 * an accounting one, and GST returns reject duplicates. The trade is made
 * knowingly in that direction.
 *
 * See docs/ACCOUNTING_ROADMAP.md section 6.
 */

/** Just the piece of a Prisma client or transaction this needs. */
export interface RawCapableDb {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
}

export interface AllocatedNumber {
  documentNumber: string;
  counter: number;
}

interface SeriesRow {
  prefix: string;
  separator: string;
  padding: number;
  counter: number;
  resetAnnually: boolean;
}

export interface AllocateOptions {
  /**
   * The fiscal year whose series to draw from, for a tenant that restarts
   * numbering each April. Null means the single continuous series, which is
   * what every live tenant uses; nothing passes a non-null value yet, because
   * no tenant has a `FiscalYear` row. The parameter exists so the annual case
   * is a seeding decision rather than a code change.
   */
  fiscalYearId?: string | null;
  /** Label to embed when the series restarts annually, e.g. "26-27". */
  fiscalYearLabel?: string | null;
  /**
   * The branch whose series to draw from. Null -- the default -- means the
   * business-wide series, which is the only row every existing tenant has.
   *
   * The two cases are mutually exclusive by design: a branch draws from its
   * own row or from nothing. If a branch could fall back to the business-wide
   * series it would hand out a number with the wrong prefix on it, and a bill
   * whose number says the wrong shop is worse than a bill that failed to
   * issue.
   */
  branchId?: string | null;
}

/**
 * Takes the next number for `documentType`, or null when the tenant has no
 * series for it.
 *
 * Must be called inside the caller's transaction so the allocation and the
 * document insert commit together.
 */
export async function allocateFromSeries(
  tx: RawCapableDb,
  tenantId: string,
  documentType: NumberedDocumentType,
  options: AllocateOptions = {},
): Promise<AllocatedNumber | null> {
  const fiscalYearId = options.fiscalYearId ?? null;
  const branchId = options.branchId ?? null;

  // `$queryRawUnsafe` with bound parameters, not interpolation: every
  // untrusted value is bound. The SQL itself is a constant apart from the
  // NULL comparisons, which cannot be parameterised the same way for both
  // cases -- `= NULL` is never true, so the IS NULL form has to be written
  // out rather than passed in.
  const sql = `
    UPDATE "number_series"
    SET "nextNumber" = "nextNumber" + 1,
        "updatedAt" = CURRENT_TIMESTAMP
    WHERE "tenantId" = $1
      AND "documentType" = $2
      AND "deletedAt" IS NULL
      AND ${fiscalYearId === null ? '"fiscalYearId" IS NULL' : `"fiscalYearId" = $${branchId === null ? 3 : 4}`}
      AND ${branchId === null ? '"branchId" IS NULL' : '"branchId" = $3'}
    RETURNING "prefix",
              "separator",
              "padding",
              "resetAnnually",
              "nextNumber" - 1 AS "counter"
  `;

  // $3 is the branch when there is one, so that the common case -- a
  // business-wide series with no fiscal year -- still binds exactly two.
  const params: unknown[] = [tenantId, documentType];
  if (branchId !== null) params.push(branchId);
  if (fiscalYearId !== null) params.push(fiscalYearId);

  const rows = await tx.$queryRawUnsafe<SeriesRow[]>(sql, ...params);
  const row = rows?.[0];

  if (!row) return null;

  return {
    counter: Number(row.counter),
    documentNumber: formatDocumentNumber(Number(row.counter), {
      prefix: row.prefix,
      separator: row.separator ?? DEFAULT_SEPARATOR,
      padding: Number(row.padding ?? DEFAULT_PADDING),
      fiscalYearLabel: row.resetAnnually ? options.fiscalYearLabel : null,
    }),
  };
}

/**
 * Allocates, then checks the number is actually free in the document table and
 * allocates again if it is not.
 *
 * The atomic UPDATE guarantees no two callers get the same counter. It cannot
 * guarantee the counter is unoccupied -- a series seeded with too low a
 * `nextNumber`, or a document numbered by hand, would collide. Each retry is
 * itself atomic, so this stays correct under concurrency; it just moves the
 * series forward past the occupied numbers once, after which it never fires.
 *
 * Returns null if the tenant has no series (the caller falls back), and throws
 * after `maxAttempts` rather than looping forever on a misconfigured series.
 */
export async function allocateUnusedFromSeries(
  tx: RawCapableDb & {
    [delegate: string]: unknown;
  },
  tenantId: string,
  documentType: NumberedDocumentType,
  isTaken: (documentNumber: string) => Promise<boolean>,
  options: AllocateOptions = {},
  maxAttempts = 50,
): Promise<AllocatedNumber | null> {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const allocated = await allocateFromSeries(
      tx,
      tenantId,
      documentType,
      options,
    );

    if (!allocated) return null;
    if (!(await isTaken(allocated.documentNumber))) return allocated;
  }

  throw new Error(
    `Could not allocate a free ${documentType} number for tenant ${tenantId} ` +
      `after ${maxAttempts} attempts; check number_series."nextNumber".`,
  );
}
