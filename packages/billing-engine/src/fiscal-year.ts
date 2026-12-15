/**
 * Fiscal years and period locks -- the pure core.
 *
 * Why this exists: documents in this product are mutable and soft-deleted. Once
 * a GST return is filed, or the books are closed for a year, a posted document
 * must not change silently -- an amended invoice behind a filed GSTR-1 makes the
 * return wrong with no trace, and a changed figure behind a closed year makes
 * the Trial Balance disagree with what was signed off.
 *
 * The rule is therefore: a closed period refuses writes. Corrections are made
 * by dating the document in an open period, or by a deliberate reopen.
 *
 * Indian fiscal years run 1 April to 31 March, and are named by both calendar
 * years they span ("2026-27"). This matters at the boundary: 31 March 2027 and
 * 1 April 2027 are in different years, so closing 2026-27 must lock the former
 * and leave the latter writable.
 *
 * Everything here is pure and date-only -- no Prisma, no Nest, no clock reads
 * beyond what is passed in -- so the boundary behaviour is testable without a
 * database. The Nest layer (`FiscalYearService`) loads rows and turns a locked
 * result into a `BadRequestException`.
 *
 * See docs/ACCOUNTING_ROADMAP.md section 3 (F4).
 */

/** Milliseconds in a day; periods are whole days, never partial. */
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * The shape this module needs from a fiscal year. `FiscalYear` rows from Prisma
 * satisfy it structurally, so nothing here has to import the client.
 */
export interface FiscalYearPeriod {
  startDate: Date;
  endDate: Date;
  isClosed: boolean;
}

/** A fiscal year's identity, independent of any stored row. */
export interface FiscalYearBounds {
  /** Indian convention: "2026-27" for 1 Apr 2026 - 31 Mar 2027. */
  name: string;
  startDate: Date;
  endDate: Date;
}

/** Why a write was allowed or refused, for the caller to report. */
export interface PeriodLockStatus<T extends FiscalYearPeriod = FiscalYearPeriod> {
  /** The fiscal year the date falls in, or null if the tenant has none. */
  fiscalYear: T | null;
  /** True only when a fiscal year exists *and* is closed. */
  locked: boolean;
  /**
   * `OPEN` -- a fiscal year covers the date and is open.
   * `CLOSED` -- a fiscal year covers the date and is closed.
   * `NO_FISCAL_YEAR` -- no fiscal year covers the date.
   *
   * `NO_FISCAL_YEAR` is deliberately *not* locked: 17 live tenants have no
   * fiscal years at all, and a lock that defaults to closed would stop every
   * one of them from billing the moment this ships. Absence of a period is
   * absence of a close decision, not a close.
   */
  reason: 'OPEN' | 'CLOSED' | 'NO_FISCAL_YEAR';
}

/**
 * Normalises a timestamp to the start of its UTC day.
 *
 * Periods are whole days, and documents carry a `DateTime` that may hold any
 * time of day (`date` defaults to `now()`). Comparing raw timestamps would make
 * an invoice stamped 31 Mar 18:00 fall outside a year ending "31 March", so
 * both sides of every comparison are flattened to a day first.
 */
export function startOfUtcDay(date: Date): Date {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
}

/**
 * The last instant belonging to `date`'s day.
 *
 * The upper bound every "as on" query wants. A date with no time means *that
 * whole day*, so a cut-off of plain midnight silently drops everything stamped
 * later the same day -- an invoice at 18:00 on 31 March falling outside a year
 * ending 31 March. The statements already guard against this; R9 found the
 * stock valuation did not, and reported stock as at 15 December that left out
 * 15 December's own purchases.
 */
export function endOfUtcDay(date: Date): Date {
  return new Date(startOfUtcDay(date).getTime() + MS_PER_DAY - 1);
}

/** The last instant we treat as belonging to `date`'s day: the next day, minus nothing. */
function startOfNextUtcDay(date: Date): Date {
  return new Date(startOfUtcDay(date).getTime() + MS_PER_DAY);
}

/**
 * The Indian fiscal year containing `date`: 1 April to 31 March.
 *
 * January, February and March belong to the year that *started* the previous
 * April -- so 15 Feb 2027 is in 2026-27, not 2027-28.
 */
export function indianFiscalYearBounds(date: Date): FiscalYearBounds {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth(); // 0 = January, 3 = April

  const startYear = month >= 3 ? year : year - 1;

  return {
    name: fiscalYearName(startYear),
    startDate: new Date(Date.UTC(startYear, 3, 1)), // 1 April
    endDate: new Date(Date.UTC(startYear + 1, 2, 31)), // 31 March
  };
}

/** "2026-27" from 2026. Two-digit suffix, which is how every Indian form prints it. */
export function fiscalYearName(startYear: number): string {
  const endSuffix = String((startYear + 1) % 100).padStart(2, '0');
  return `${startYear}-${endSuffix}`;
}

/**
 * True when `date`'s day falls inside the period, both ends inclusive.
 *
 * Inclusive at both ends is the whole point of the boundary: a year ending
 * 31 March must own 31 March.
 */
export function containsDate(period: FiscalYearPeriod, date: Date): boolean {
  const day = startOfUtcDay(date).getTime();
  return (
    day >= startOfUtcDay(period.startDate).getTime() &&
    day < startOfNextUtcDay(period.endDate).getTime()
  );
}

/**
 * The fiscal year among `periods` that contains `date`, or null.
 *
 * Overlapping periods are a data error the database cannot express a constraint
 * for; if they happen, the first match wins deterministically by start date so
 * the answer never depends on row order.
 */
export function resolveFiscalYear<T extends FiscalYearPeriod>(
  periods: readonly T[],
  date: Date,
): T | null {
  const matches = periods
    .filter((period) => containsDate(period, date))
    .sort(
      (a, b) =>
        startOfUtcDay(a.startDate).getTime() -
        startOfUtcDay(b.startDate).getTime(),
    );

  return matches[0] ?? null;
}

/**
 * Whether a document dated `date` may be written, given the tenant's fiscal
 * years. This is the single decision every write path asks for.
 */
export function periodLockStatus<T extends FiscalYearPeriod>(
  periods: readonly T[],
  date: Date,
): PeriodLockStatus<T> {
  const fiscalYear = resolveFiscalYear(periods, date);

  if (!fiscalYear) {
    return { fiscalYear: null, locked: false, reason: 'NO_FISCAL_YEAR' };
  }

  return {
    fiscalYear,
    locked: fiscalYear.isClosed,
    reason: fiscalYear.isClosed ? 'CLOSED' : 'OPEN',
  };
}

/**
 * The message a user sees when a write is refused. Written to be actionable:
 * it names the period, the date they used, and both ways out.
 */
export function periodClosedMessage(
  documentLabel: string,
  date: Date,
  fiscalYearName: string,
  periodEnd: Date,
): string {
  const asDay = (value: Date) => startOfUtcDay(value).toISOString().slice(0, 10);

  return (
    `Cannot save this ${documentLabel}: the books for fiscal year ${fiscalYearName} ` +
    `(up to ${asDay(periodEnd)}) are closed, and the date you used is ${asDay(date)}. ` +
    `Reopen that fiscal year in Settings, or date the ${documentLabel} inside an open period.`
  );
}
