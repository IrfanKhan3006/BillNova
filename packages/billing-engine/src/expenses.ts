import { Decimal, ZERO, sum, toAmount, toFixedString } from './money';
import type { MoneyInput } from './money';
import type { PostingDocument, Settlement, TaxBreakup } from './posting';

/**
 * Turning an expense a person recorded into a document the posting engine can
 * post.
 *
 * WHY THIS IS A SEPARATE STEP AND NOT A POSTING RULE
 * A `PostingRule` is serialisable data -- instructions of the form "put this
 * amount on this side of this slot" -- which is what lets a tenant's rulebook
 * live in a database row. Data cannot hold a condition, and an expense needs
 * one: whether the GST on it is claimable decides which ledger it lands in.
 * So the condition is resolved here, before the rule, where it is pure and can
 * be tested exhaustively; the rule then has nothing to decide.
 *
 * THE RULE BEING APPLIED
 * Input tax credit is not available on everything. Section 17(5) blocks it on
 * motor cars, on food and beverages, on client entertainment, on membership
 * fees, on works contracts for immovable property, and more. When credit is
 * blocked the tax is **not** a receivable -- nobody is going to refund it -- so
 * it is part of what the expense cost, and it belongs in the expense head.
 *
 * Getting this wrong is expensive in a specific way. Posting blocked tax to
 * Input CGST does two things at once: it overstates the credit claimed in
 * table 4 of GSTR-3B, which is what the department reconciles against GSTR-2B
 * and asks about, and it understates the expense, which overstates profit and
 * therefore the income tax on it. One mistake, two wrong returns, and the
 * balance sheet carries a receivable that will never be received.
 *
 * WHAT THIS DOES NOT DECIDE
 * Whether credit is eligible. That is a judgement about the nature of the
 * supply, and it is the caller's to record -- `itcEligible` is passed in. This
 * function only places the money correctly once someone has decided. Phase 2
 * left ITC eligibility unrecorded, so table 4(B) of the 3B reads zero and says
 * so; this is the field that begins to fix it.
 */

export interface ExpenseInput {
  sourceId: string;
  /** Document number, e.g. EXP-00042. */
  number: string;
  date: Date;
  /** The expense head to debit, as a ledger code from the tenant's chart. */
  expenseLedgerCode: string;
  /** Net of tax, as entered. */
  taxableValue: MoneyInput;
  /** The GST on it, if any. Split by the caller, as every other document is. */
  tax?: TaxBreakup;
  /**
   * Whether the GST on this expense may be claimed as input credit.
   *
   * Required rather than defaulted, because both defaults are wrong. Defaulting
   * to eligible silently inflates every 3B claim for a tenant who never
   * considers the question; defaulting to ineligible silently throws away real
   * money. The caller must say.
   */
  itcEligible: boolean;
  /** Cash, bank, or left owing to the supplier. */
  settlement: Settlement;
  /** The supplier, where there is one. Required in practice for a payable. */
  partyId?: string;
  narration?: string;
  revision?: number;
  /**
   * Which part of the business the cost belongs to, as a cost centre's code.
   * Passed through to every line of the posting -- see `PostingDocument` for
   * why every line and not just the expense line.
   */
  costCentre?: string;
}

export interface ExpenseAllocation {
  /** What is debited to the expense head. */
  expenseAmount: Decimal;
  /** What is debited to the input tax heads. Zero when credit is blocked. */
  claimableTax: TaxBreakup;
  /** Tax folded into the expense because credit is blocked. */
  blockedTax: Decimal;
  total: Decimal;
}

function taxTotal(tax: TaxBreakup | undefined): Decimal {
  if (!tax) return ZERO;
  return sum(
    sum(toAmount(tax.cgst), toAmount(tax.sgst)),
    sum(toAmount(tax.igst), toAmount(tax.cess)),
  );
}

/**
 * Splits an expense into what is claimable and what is cost.
 *
 * Exposed separately from `buildExpensePosting` so a UI can show a person the
 * consequence of the eligibility flag before they save -- "₹1,800 of this is
 * yours to claim" against "₹1,800 of this is yours to bear" is the difference
 * the flag makes, and it should not first appear in a return three weeks
 * later.
 */
export function allocateExpense(input: {
  taxableValue: MoneyInput;
  tax?: TaxBreakup;
  itcEligible: boolean;
}): ExpenseAllocation {
  const taxable = toAmount(input.taxableValue);
  const tax = taxTotal(input.tax);
  const total = sum(taxable, tax);

  if (input.itcEligible) {
    return {
      expenseAmount: taxable,
      claimableTax: {
        cgst: toAmount(input.tax?.cgst),
        sgst: toAmount(input.tax?.sgst),
        igst: toAmount(input.tax?.igst),
        cess: toAmount(input.tax?.cess),
      },
      blockedTax: ZERO,
      total,
    };
  }

  // Blocked: the whole tax becomes cost. The total is unchanged -- the same
  // money left the business either way, which is the invariant worth holding
  // on to, because it means the eligibility flag can be corrected later
  // without the amount paid ever moving.
  return {
    expenseAmount: total,
    claimableTax: {},
    blockedTax: tax,
    total,
  };
}

/**
 * Builds the `PostingDocument` for an expense.
 *
 * Note what is *not* passed through: `roundOff`. An expense is entered as an
 * amount someone was charged, not computed from lines and a rate, so there is
 * no rounding difference to book. If a future expense form computes tax from a
 * rate, the difference belongs in `roundOff` as it does on an invoice -- and
 * `assertTotalsConsistent` in the engine will insist on it rather than let the
 * entry go unbalanced.
 */
export function buildExpensePosting(input: ExpenseInput): PostingDocument {
  const code = input.expenseLedgerCode?.trim();
  if (!code) {
    throw new Error('An expense needs an expense head to debit.');
  }

  const allocation = allocateExpense(input);

  if (allocation.total.isZero()) {
    throw new Error(
      `Expense ${input.number} has no amount, so there is nothing to post.`,
    );
  }
  if (allocation.total.isNegative()) {
    throw new Error(
      `Expense ${input.number} totals ${toFixedString(allocation.total)}. ` +
        `A negative expense is a credit note against one, not an expense.`,
    );
  }

  return {
    sourceType: 'EXPENSE',
    sourceId: input.sourceId,
    number: input.number,
    date: input.date,
    expenseLedgerCode: code,
    settlement: input.settlement,
    taxableValue: allocation.expenseAmount,
    tax: allocation.claimableTax,
    total: allocation.total,
    ...(input.partyId ? { partyId: input.partyId } : {}),
    ...(input.narration ? { narration: input.narration } : {}),
    ...(input.costCentre ? { costCentre: input.costCentre } : {}),
    ...(input.revision !== undefined ? { revision: input.revision } : {}),
  };
}
