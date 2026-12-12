/**
 * Document number formatting.
 *
 * Kept pure and separate from allocation so the format can be tested without
 * a database. Allocation itself must be atomic and therefore lives in the API
 * service, which does it in one `UPDATE ... RETURNING`.
 *
 * Replaces a scheme that hardcoded a 5-digit pad and a "-" separator in the
 * numbering helper, and held a prefix/counter pair per document type as
 * columns on the tenant row. See docs/ACCOUNTING_ROADMAP.md section 6.
 */

/**
 * The document types that carry their own number series.
 *
 * Deliberately NOT the same set as `DocumentType` in `./ledger`, which lists
 * what posts to the ledger. A quotation or a sales order is numbered but
 * produces no journal entry, and a journal voucher posts but is not a trading
 * document, so the two sets overlap without being the same thing. Collapsing
 * them would force one to carry members the other must reject.
 */
export const DOCUMENT_TYPES = [
  'INVOICE',
  'ADVANCE',
  'PURCHASE',
  'QUOTATION',
  'SALES_ORDER',
  'PURCHASE_ORDER',
  'CREDIT_NOTE',
  'DEBIT_NOTE',
  'CHALLAN',
  // Phase 1 voucher types. The old tenant columns had no room for these,
  // which is the immediate reason this table exists.
  'JOURNAL',
  'CONTRA',
  'RECEIPT',
  'PAYMENT',
  // Phase 3.
  'EXPENSE',
] as const;

export type NumberedDocumentType = (typeof DOCUMENT_TYPES)[number];

/** The prefixes the tenant columns defaulted to, so seeding preserves them. */
export const DEFAULT_PREFIXES: Record<NumberedDocumentType, string> = {
  INVOICE: 'INV',
  ADVANCE: 'ADV',
  PURCHASE: 'PUR',
  QUOTATION: 'QT',
  SALES_ORDER: 'SO',
  PURCHASE_ORDER: 'PO',
  CREDIT_NOTE: 'CN',
  DEBIT_NOTE: 'DN',
  CHALLAN: 'DC',
  JOURNAL: 'JV',
  CONTRA: 'CV',
  RECEIPT: 'RV',
  PAYMENT: 'PV',
  EXPENSE: 'EXP',
};

export interface NumberFormat {
  prefix: string;
  separator?: string;
  padding?: number;
  /**
   * Optional fiscal-year label inserted before the counter, e.g. "26-27", so a
   * series that restarts each April stays unambiguous: INV-26-27-00001.
   */
  fiscalYearLabel?: string | null;
}

export const DEFAULT_SEPARATOR = '-';
export const DEFAULT_PADDING = 5;

/**
 * Builds a document number. The counter is padded to at least `padding`
 * digits and is never truncated: once a tenant passes 99999 the number simply
 * grows a digit rather than wrapping and colliding with an existing document.
 */
export function formatDocumentNumber(
  counter: number,
  format: NumberFormat,
): string {
  if (!Number.isInteger(counter) || counter < 1) {
    throw new RangeError(`Document counter must be a positive integer: ${counter}`);
  }

  const separator = format.separator ?? DEFAULT_SEPARATOR;
  const padding = format.padding ?? DEFAULT_PADDING;
  const parts = [format.prefix];

  if (format.fiscalYearLabel) parts.push(format.fiscalYearLabel);
  parts.push(String(counter).padStart(padding, '0'));

  return parts.join(separator);
}

/**
 * The Indian fiscal year label for a date: 1 April 2026 to 31 March 2027 is
 * "26-27". Used when a series restarts annually.
 */
export function fiscalYearLabel(date: Date): string {
  const year = date.getUTCFullYear();
  const startYear = date.getUTCMonth() >= 3 ? year : year - 1; // April is month 3
  const two = (y: number) => String(y % 100).padStart(2, '0');
  return `${two(startYear)}-${two(startYear + 1)}`;
}

/** True when a date falls in the Indian fiscal year beginning in `startYear`. */
export function isInFiscalYear(date: Date, startYear: number): boolean {
  const start = Date.UTC(startYear, 3, 1);
  const end = Date.UTC(startYear + 1, 2, 31, 23, 59, 59, 999);
  const t = date.getTime();
  return t >= start && t <= end;
}
