import { Decimal, MoneyInput, isZero, subtract, toAmount, toFixedString } from './money';
import {
  JournalEntry,
  JournalLine,
  Side,
  credit,
  debit,
  dropZeroLines,
  isBalanced,
  totalCredit,
  totalDebit,
} from './ledger';
import { UnbalancedEntryError } from './posting';

/**
 * Entries that are not derived from a source document: manual vouchers, and
 * the opening-balance voucher.
 *
 * `postDocument` exists for documents, where the lines follow from a rule and
 * the user never chooses a ledger. A Journal or Contra voucher is the opposite
 * case -- the user names the ledgers and the amounts -- so there is no rule to
 * apply, and the engine's job narrows to refusing anything that does not
 * balance.
 *
 * Kept in the same package, and funnelled through the same
 * `UnbalancedEntryError`, so that there is exactly one definition of "a
 * balanced entry" in the system. Pure: no I/O, no clock, no database.
 */

/** Source types that do not come from a billing document. */
export type NonDocumentSourceType = 'MANUAL' | 'OPENING_BALANCE';

/**
 * The voucher types a user may raise by hand.
 *
 * Sales, Purchase, Credit Note and Debit Note are deliberately absent: those
 * are produced by documents, and letting a user hand-write one would put a
 * sale in the books that no invoice backs, which is precisely what a GSTR-1
 * reconciliation then cannot explain.
 */
export const MANUAL_VOUCHER_TYPES = [
  'JOURNAL',
  'CONTRA',
  'RECEIPT',
  'PAYMENT',
] as const;

export type ManualVoucherType = (typeof MANUAL_VOUCHER_TYPES)[number];

export function isManualVoucherType(
  type: string,
): type is ManualVoucherType {
  return (MANUAL_VOUCHER_TYPES as readonly string[]).includes(type);
}

/** One line as a user entered it: a ledger, a side and an amount. */
export interface ManualLineInput {
  ledgerCode: string;
  side: Side;
  amount: MoneyInput;
  partyId?: string;
  costCentre?: string;
  narration?: string;
}

export interface ManualVoucherInput {
  type: ManualVoucherType;
  number: string;
  date: Date;
  narration?: string;
  lines: readonly ManualLineInput[];
}

export class InvalidVoucherError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidVoucherError';
  }
}

/**
 * Turns hand-entered lines into a balanced journal entry, or throws.
 *
 * The checks are deliberately strict, because a manual voucher is the one
 * place a user can put anything at all into the books:
 *
 *   - at least two lines, because a one-line entry cannot balance;
 *   - no zero amounts, which would be an invisible line in a Day Book;
 *   - no negative amounts -- a user who means "credit" picks the credit side,
 *     and allowing a negative debit would make the same entry representable
 *     two ways and the debit/credit columns of a Trial Balance meaningless;
 *   - a ledger may appear more than once (a payment settling several bills is
 *     an ordinary voucher), so that is not an error;
 *   - debits equal credits exactly, by Decimal comparison, never an epsilon.
 */
export function buildManualEntry(
  input: ManualVoucherInput,
  sourceId: string,
  revision = 1,
): JournalEntry {
  if (!isManualVoucherType(input.type)) {
    throw new InvalidVoucherError(
      `${String(input.type)} is not a voucher type that may be raised by hand. ` +
        `Sales, Purchase, Credit Note and Debit Note entries come from documents.`,
    );
  }

  if (!input.lines || input.lines.length < 2) {
    throw new InvalidVoucherError(
      'A voucher needs at least two lines: one debit and one credit.',
    );
  }

  const built: JournalLine[] = input.lines.map((l, i) => {
    const amount = toAmount(l.amount);

    if (isZero(amount)) {
      throw new InvalidVoucherError(
        `Line ${i + 1} (${l.ledgerCode}) has no amount.`,
      );
    }
    if (amount.isNegative()) {
      throw new InvalidVoucherError(
        `Line ${i + 1} (${l.ledgerCode}) has a negative amount. ` +
          `Put it on the other side instead.`,
      );
    }
    if (!l.ledgerCode || !l.ledgerCode.trim()) {
      throw new InvalidVoucherError(`Line ${i + 1} has no ledger.`);
    }

    const extra = {
      ...(l.partyId ? { partyId: l.partyId } : {}),
      ...(l.costCentre ? { costCentre: l.costCentre } : {}),
      ...(l.narration ? { narration: l.narration } : {}),
    };

    return l.side === 'DEBIT'
      ? debit(l.ledgerCode, amount, extra)
      : credit(l.ledgerCode, amount, extra);
  });

  const lines = dropZeroLines(built);
  const d = totalDebit(lines);
  const c = totalCredit(lines);

  const hasDebit = lines.some((l) => !isZero(l.debit));
  const hasCredit = lines.some((l) => !isZero(l.credit));
  if (!hasDebit || !hasCredit) {
    throw new InvalidVoucherError(
      'A voucher needs at least one debit and at least one credit.',
    );
  }

  if (!isBalanced(lines)) {
    throw new InvalidVoucherError(
      `This voucher does not balance: debits ${toFixedString(d)} against ` +
        `credits ${toFixedString(c)}, a difference of ` +
        `${toFixedString(subtract(d, c))}.`,
    );
  }

  return {
    voucher: {
      type: input.type,
      number: input.number,
      date: input.date,
      ...(input.narration ? { narration: input.narration } : {}),
    },
    sourceType: 'MANUAL',
    sourceId,
    revision,
    lines,
    totalDebit: d,
    totalCredit: c,
  };
}

/** A ledger's opening balance as the user stated it. */
export interface OpeningBalanceInput {
  ledgerCode: string;
  /** On the ledger's natural side: debit for ASSET/EXPENSE, credit otherwise. */
  nature: 'ASSET' | 'LIABILITY' | 'INCOME' | 'EXPENSE' | 'EQUITY';
  amount: MoneyInput;
  partyId?: string;
}

/**
 * Builds the single opening-balance voucher for a tenant.
 *
 * Opening balances rarely balance on their own -- a tenant types in their
 * debtors and their bank and stops -- so the difference is posted to the
 * suspense ledger passed in (the Capital Account by default). That is what a
 * bookkeeper does with an incomplete opening Trial Balance, and it is far
 * better than the alternatives: refusing the voucher leaves the tenant unable
 * to start, and silently dropping the difference puts a Balance Sheet that
 * does not balance in front of them.
 *
 * The suspense amount is therefore a visible, named figure the tenant can see
 * and correct, not a plug.
 */
export function buildOpeningBalanceEntry(
  balances: readonly OpeningBalanceInput[],
  options: {
    number: string;
    date: Date;
    sourceId: string;
    /** Where an unmatched difference goes. */
    suspenseLedgerCode?: string;
  },
): JournalEntry {
  const suspense = options.suspenseLedgerCode ?? 'CAPITAL_ACCOUNT';

  const lines: JournalLine[] = [];

  for (const b of balances) {
    const amount = toAmount(b.amount);
    if (isZero(amount)) continue;

    const naturalSide: Side =
      b.nature === 'ASSET' || b.nature === 'EXPENSE' ? 'DEBIT' : 'CREDIT';

    const extra = b.partyId ? { partyId: b.partyId } : {};

    // A negative opening balance is meaningful -- an overdrawn bank account --
    // so it flips side rather than being refused.
    const flip = amount.isNegative();
    const magnitude = flip ? toAmount(amount.negated()) : amount;
    const side: Side = flip
      ? naturalSide === 'DEBIT'
        ? 'CREDIT'
        : 'DEBIT'
      : naturalSide;

    lines.push(
      side === 'DEBIT'
        ? debit(b.ledgerCode, magnitude, extra)
        : credit(b.ledgerCode, magnitude, extra),
    );
  }

  if (lines.length === 0) {
    throw new InvalidVoucherError(
      'No opening balances were given, so there is nothing to post.',
    );
  }

  const d = totalDebit(lines);
  const c = totalCredit(lines);
  const difference = subtract(d, c);

  if (!isZero(difference)) {
    // Debits exceed credits -> the funds side is short -> credit suspense.
    lines.push(
      difference.isPositive()
        ? credit(suspense, difference, {
            narration: 'Opening difference',
          })
        : debit(suspense, toAmount(difference.negated()), {
            narration: 'Opening difference',
          }),
    );
  }

  const finalDebit = totalDebit(lines);
  const finalCredit = totalCredit(lines);

  // Unreachable: the suspense line above was sized to the difference. Kept
  // because it is the one guarantee this package makes, and a future edit to
  // the suspense logic should fail here rather than in a Trial Balance.
  if (!isBalanced(lines)) {
    throw new InvalidVoucherError(
      `Opening balances do not balance even after the suspense posting: ` +
        `debits ${toFixedString(finalDebit)} against credits ${toFixedString(
          finalCredit,
        )}.`,
    );
  }

  return {
    voucher: {
      type: 'OPENING_BALANCE',
      number: options.number,
      date: options.date,
      narration: 'Opening balances',
    },
    sourceType: 'OPENING_BALANCE',
    sourceId: options.sourceId,
    revision: 1,
    lines,
    totalDebit: finalDebit,
    totalCredit: finalCredit,
  };
}

/**
 * The mirror image of an entry: every debit becomes a credit and vice versa.
 *
 * This is the only way a posted entry is ever corrected. Nothing updates or
 * deletes a journal line, so the Day Book keeps showing that the original
 * happened and that it was reversed -- which is what makes a closed period
 * mean anything (roadmap F4) and what an auditor expects to find.
 */
export function reverseEntry(
  entry: JournalEntry,
  options: { number?: string; date?: Date; narration?: string } = {},
): JournalEntry {
  const lines: JournalLine[] = entry.lines.map((l) => ({
    ledger: l.ledger,
    debit: l.credit,
    credit: l.debit,
    ...(l.partyId ? { partyId: l.partyId } : {}),
    ...(l.costCentre ? { costCentre: l.costCentre } : {}),
    ...(l.narration ? { narration: l.narration } : {}),
  }));

  const d = totalDebit(lines);
  const c = totalCredit(lines);

  // A reversal of a balanced entry is balanced by construction, but the check
  // is kept: it costs nothing and it is the one guarantee this package makes.
  if (!isBalanced(lines)) {
    throw new UnbalancedEntryError(entry.sourceType, entry.sourceId, d, c, lines);
  }

  return {
    voucher: {
      type: entry.voucher.type,
      number: options.number ?? entry.voucher.number,
      date: options.date ?? entry.voucher.date,
      narration:
        options.narration ??
        `Reversal of ${entry.voucher.type} ${entry.voucher.number}`,
    },
    sourceType: entry.sourceType,
    sourceId: entry.sourceId,
    revision: entry.revision,
    lines,
    totalDebit: d,
    totalCredit: c,
  };
}

/** Sum of a side across entries, for a reconciliation check. */
export function entriesBalance(entries: readonly JournalEntry[]): {
  debit: Decimal;
  credit: Decimal;
  ties: boolean;
} {
  const lines = entries.flatMap((e) => e.lines);
  const d = totalDebit(lines);
  const c = totalCredit(lines);
  return { debit: d, credit: c, ties: isZero(subtract(d, c)) };
}
