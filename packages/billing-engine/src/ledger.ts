import { Decimal, equals, isZero, money, sum, toAmount } from './money';

/**
 * The ledger domain, as in-memory types only.
 *
 * Why types here and not Prisma models: the roadmap (section 4) requires the
 * posting engine to be a pure, database-free core that every API module calls
 * through one entry point. If these shapes came from `@prisma/client` the
 * engine could only be tested against a database, which is exactly the
 * situation section 2.5 describes as the largest execution risk in the plan.
 * The Prisma models land in Phase 0 and will *structurally match* what is
 * declared here -- `LedgerGroup`, `Ledger`, `Voucher`, `JournalEntry`,
 * `JournalLine` -- but the engine will keep taking and returning these plain
 * objects, so the tests never need a connection.
 *
 * Every amount is a `Decimal` and every arithmetic step goes through
 * `./money`. See the comment at the top of `money.ts` for why.
 */

/**
 * The five natures a ledger group can have.
 *
 * `nature` -- not the group's name -- is what the statement derivations key
 * off. It decides two things that nothing else can decide:
 *   - which side is "positive" for the group (debit for ASSET/EXPENSE,
 *     credit for LIABILITY/INCOME/EQUITY), and
 *   - whether a balance lands in the P&L (INCOME, EXPENSE) or the Balance
 *     Sheet (ASSET, LIABILITY, EQUITY).
 *
 * Keeping this as an explicit field rather than inferring it from the group
 * tree means a tenant can add their own sub-group without the statements
 * silently mis-filing it.
 */
export type LedgerNature =
  | 'ASSET'
  | 'LIABILITY'
  | 'INCOME'
  | 'EXPENSE'
  | 'EQUITY';

/** Debit or credit. There is no third option, and no signed-amount shortcut. */
export type Side = 'DEBIT' | 'CREDIT';

/**
 * A node in the Chart of Accounts tree, in the Tally sense: groups nest, and
 * ledgers hang off a group. `parent` is a group code, or `null` for one of
 * the primary groups.
 */
export interface LedgerGroup {
  code: string;
  name: string;
  nature: LedgerNature;
  parent: string | null;
  /**
   * True for the handful of groups the engine itself depends on (Duties &
   * Taxes, Sundry Debtors, Sundry Creditors...). A tenant may rename them but
   * must not delete them, or posting breaks.
   */
  reserved?: boolean;
}

/**
 * A posting account. `code` is the stable identifier the posting map points
 * at; `name` is what a user sees and may rename freely.
 */
export interface Ledger {
  code: string;
  name: string;
  group: string;
  /**
   * Cached from the ledger's group for convenience. The chart-of-accounts
   * module is responsible for keeping the two in step, and
   * `validateChartOfAccounts` asserts it.
   */
  nature: LedgerNature;
  /** True for ledgers that always carry a party (debtors, creditors). */
  isPartyLedger?: boolean;
  /** Opening balance, expressed on its natural side. Defaults to zero. */
  openingBalance?: Decimal;
  reserved?: boolean;
}

/**
 * The kinds of source document the engine can post. Voucher type is derived
 * from this, never typed in by hand.
 */
export type DocumentType =
  | 'SALES_INVOICE'
  | 'PURCHASE_INVOICE'
  | 'PAYMENT_RECEIVED'
  | 'PAYMENT_MADE'
  | 'CREDIT_NOTE'
  | 'DEBIT_NOTE'
  | 'EXPENSE'
  | 'CHEQUE_CLEARED'
  | 'CHEQUE_BOUNCED'
  /** Period-end stock, brought onto the Balance Sheet. Roadmap R9. */
  | 'CLOSING_STOCK'
  /** The same stock, charged back to the new period as it opens. */
  | 'OPENING_STOCK';

/** Tally's voucher taxonomy, which Indian users expect to see in a Day Book. */
export type VoucherType =
  | 'SALES'
  | 'PURCHASE'
  | 'RECEIPT'
  | 'PAYMENT'
  | 'CREDIT_NOTE'
  | 'DEBIT_NOTE'
  | 'JOURNAL'
  | 'CONTRA'
  | 'OPENING_BALANCE';

/**
 * Everything an entry can be sourced from: a billing document, a voucher the
 * user typed, or the one-off opening-balance posting.
 *
 * Separate from `DocumentType` because only a `DocumentType` has a posting
 * rule. The other two carry their lines with them -- a user chose them -- so
 * there is nothing for the rulebook to decide and `postDocument` does not
 * accept them.
 */
export type EntrySourceType = DocumentType | 'MANUAL' | 'OPENING_BALANCE';

/**
 * A voucher: the accounting document a journal entry belongs to. Separate
 * from `JournalEntry` because one voucher may, later, carry more than one
 * entry (a reversal supersedes rather than edits -- roadmap F4).
 */
export interface Voucher {
  type: VoucherType;
  /** Human-facing number, e.g. INV-00042. */
  number: string;
  date: Date;
  narration?: string;
}

/**
 * One line of a journal entry.
 *
 * Both `debit` and `credit` are present and exactly one of them is non-zero.
 * A single signed `amount` column would be shorter but it makes an
 * unbalanced entry representable in a way a Trial Balance cannot show, and it
 * does not match what a CA reads.
 */
export interface JournalLine {
  ledger: string;
  debit: Decimal;
  credit: Decimal;
  /** Party this line is against, for debtor/creditor ageing. */
  partyId?: string;
  /** Phase 3 dimensions; carried now so the shape does not change later. */
  costCentre?: string;
  narration?: string;
}

/**
 * A balanced set of lines. Constructed only by `postDocument`, which refuses
 * to return an unbalanced one, so holding a `JournalEntry` is itself the
 * guarantee that debits equal credits.
 */
export interface JournalEntry {
  voucher: Voucher;
  sourceType: EntrySourceType;
  sourceId: string;
  /** Incremented when a document is re-posted. See idempotency, section 4. */
  revision: number;
  lines: JournalLine[];
  totalDebit: Decimal;
  totalCredit: Decimal;
}

/** A line with a debit and a zero credit. */
export function debit(
  ledger: string,
  amount: Decimal,
  extra: Omit<JournalLine, 'ledger' | 'debit' | 'credit'> = {},
): JournalLine {
  return { ledger, debit: toAmount(amount), credit: toAmount(0), ...extra };
}

/** A line with a credit and a zero debit. */
export function credit(
  ledger: string,
  amount: Decimal,
  extra: Omit<JournalLine, 'ledger' | 'debit' | 'credit'> = {},
): JournalLine {
  return { ledger, debit: toAmount(0), credit: toAmount(amount), ...extra };
}

/**
 * Builds a line on `side`, moving it to the other side if the amount is
 * negative.
 *
 * This is the one place negative amounts are allowed to appear, and it exists
 * for round-off: the rupee difference can go either way, and "credit Round
 * Off by -0.41" must be recorded as "debit Round Off 0.41". A stored negative
 * credit would tie arithmetically but is not a thing in bookkeeping, and it
 * would corrupt the debit and credit columns of a Trial Balance.
 */
export function line(
  ledger: string,
  side: Side,
  amount: Decimal,
  extra: Omit<JournalLine, 'ledger' | 'debit' | 'credit'> = {},
): JournalLine {
  const value = toAmount(amount);
  const flip = value.isNegative();
  const magnitude = flip ? toAmount(value.negated()) : value;
  const effective: Side = flip ? (side === 'DEBIT' ? 'CREDIT' : 'DEBIT') : side;
  return effective === 'DEBIT'
    ? debit(ledger, magnitude, extra)
    : credit(ledger, magnitude, extra);
}

export function totalDebit(lines: readonly JournalLine[]): Decimal {
  return sum(...lines.map((l) => l.debit));
}

export function totalCredit(lines: readonly JournalLine[]): Decimal {
  return sum(...lines.map((l) => l.credit));
}

/** Exact, Decimal-based balance check. Never use `===` on these. */
export function isBalanced(lines: readonly JournalLine[]): boolean {
  return equals(totalDebit(lines), totalCredit(lines));
}

/** Drops lines that would post nothing, so entries stay readable. */
export function dropZeroLines(lines: readonly JournalLine[]): JournalLine[] {
  return lines.filter((l) => !(isZero(l.debit) && isZero(l.credit)));
}

/** A ledger's opening balance, expressed as a debit/credit pair. */
export function openingLine(ledger: Ledger): JournalLine {
  const opening = money(ledger.openingBalance);
  const naturalSide: Side =
    ledger.nature === 'ASSET' || ledger.nature === 'EXPENSE'
      ? 'DEBIT'
      : 'CREDIT';
  return line(ledger.code, naturalSide, opening);
}
