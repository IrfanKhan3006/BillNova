/**
 * Shared pieces for the accounting screens (roadmap Phase 1).
 *
 * Every figure on these screens comes from `journal_lines` via
 * `/accounting/*`, never from an invoice. That boundary is deliberate and it
 * is the reason Reports and Accounting can disagree: Reports sums documents,
 * Accounting reads the ledger. Keep them apart.
 */

/** The voucher types a user may raise by hand. Documents post their own. */
export const MANUAL_VOUCHER_TYPES = [
  'JOURNAL',
  'CONTRA',
  'RECEIPT',
  'PAYMENT',
] as const;

export type ManualVoucherType = (typeof MANUAL_VOUCHER_TYPES)[number];

export const VOUCHER_TYPE_HELP: Record<ManualVoucherType, string> = {
  JOURNAL: 'Any adjustment that is not money moving — depreciation, a write-off, closing stock.',
  CONTRA: 'Money between your own accounts — cash deposited to bank, or drawn from it.',
  RECEIPT: 'Money in that is not against a bill.',
  PAYMENT: 'Money out that is not against a purchase bill.',
};

export type LedgerNature = 'ASSET' | 'LIABILITY' | 'EQUITY' | 'INCOME' | 'EXPENSE';

export interface LedgerOption {
  id: string;
  code: string;
  name: string;
  nature: LedgerNature;
  isPartyLedger: boolean;
  isReserved: boolean;
  group: { code: string; name: string };
}

/**
 * Indian-format currency.
 *
 * Statements are read in lakhs and crores, so the en-IN grouping is not a
 * nicety: 2448826.45 as "24,48,826.45" is the only grouping a CA reads at a
 * glance.
 */
export function formatAmount(value: number | string | null | undefined): string {
  const n = Number(value ?? 0);
  return new Intl.NumberFormat('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number.isFinite(n) ? n : 0);
}

export function formatRupees(value: number | string | null | undefined): string {
  return `₹${formatAmount(value)}`;
}

/** A blank cell rather than "0.00", so a Trial Balance column reads cleanly. */
export function amountOrBlank(value: number | null | undefined): string {
  return Number(value ?? 0) === 0 ? '' : formatAmount(value);
}

export function formatDate(value: string | Date | null | undefined): string {
  if (!value) return '';
  const d = new Date(value);
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleDateString('en-IN', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
      });
}

/**
 * The current Indian financial year, 1 April to 31 March.
 *
 * Statements default to it because a financial year is the only period a
 * Trial Balance is normally read over, and defaulting to "all time" gives a
 * P&L that mixes years and means nothing.
 */
export function currentFinancialYear(today = new Date()): { from: string; to: string } {
  const year = today.getMonth() >= 3 ? today.getFullYear() : today.getFullYear() - 1;
  return { from: `${year}-04-01`, to: `${year + 1}-03-31` };
}

export function financialYearLabel(from: string): string {
  const y = Number(from.slice(0, 4));
  return Number.isFinite(y) ? `FY ${y}–${String(y + 1).slice(2)}` : '';
}

/** Builds the from/to query the statement routes take. */
export function periodParams(from: string, to: string): Record<string, string> {
  const params: Record<string, string> = {};
  if (from) params.from = from;
  if (to) params.to = to;
  return params;
}

/**
 * Turns an API error into something a user can act on.
 *
 * The 403 from `assertEnabled` is the one that matters: it is not a bug and
 * not a permission the user can grant themselves, so it must not read like a
 * crash.
 */
export function isNotEnabledError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /not switched on/i.test(msg);
}

export const NATURE_LABEL: Record<string, string> = {
  ASSET: 'Asset',
  LIABILITY: 'Liability',
  EQUITY: 'Equity',
  INCOME: 'Income',
  EXPENSE: 'Expense',
};
