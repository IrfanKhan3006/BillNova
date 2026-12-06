import { Decimal, ZERO, isZero, subtract, sum, toAmount } from './money';
import { DEFAULT_LEDGERS } from './chart-of-accounts';
import {
  JournalEntry,
  JournalLine,
  Ledger,
  LedgerNature,
  openingLine,
} from './ledger';

/**
 * Trial Balance, P&L and Balance Sheet, derived from journal lines only.
 *
 * Why this module exists separately: section 2.4 found that today's reports
 * aggregate `invoice`, `payment` and `invoiceItem` directly and sum them in
 * JS, which can produce a sales report but is structurally incapable of
 * producing a Trial Balance. These functions take `JournalEntry[]` and
 * nothing else -- there is no code path from here to a document table, by
 * construction, so nobody can "improve" a statement by querying invoices.
 *
 * All pure. Exact Decimal arithmetic throughout.
 */

/** One ledger's movement, before it is presented on either side. */
export interface LedgerBalance {
  ledger: string;
  name: string;
  nature: LedgerNature;
  debit: Decimal;
  credit: Decimal;
  /** `debit - credit`. Positive is a debit balance. */
  net: Decimal;
}

export interface TrialBalanceRow {
  ledger: string;
  name: string;
  nature: LedgerNature;
  /** Net balance shown on its side; the other column is zero. */
  debit: Decimal;
  credit: Decimal;
}

export interface TrialBalance {
  rows: TrialBalanceRow[];
  totalDebit: Decimal;
  totalCredit: Decimal;
  /** `totalDebit - totalCredit`. Must be exactly zero. */
  difference: Decimal;
  ties: boolean;
}

export interface StatementLine {
  ledger: string;
  name: string;
  /** Amount on the ledger's natural side; may be negative for a contra. */
  amount: Decimal;
}

export interface ProfitAndLoss {
  income: StatementLine[];
  expenses: StatementLine[];
  totalIncome: Decimal;
  totalExpenses: Decimal;
  netProfit: Decimal;
}

export interface BalanceSheet {
  assets: StatementLine[];
  liabilities: StatementLine[];
  equity: StatementLine[];
  totalAssets: Decimal;
  totalLiabilities: Decimal;
  totalEquity: Decimal;
  /** Carried in from the P&L; without it the sheet cannot balance. */
  netProfit: Decimal;
  /** `totalAssets - (totalLiabilities + totalEquity + netProfit)`. */
  difference: Decimal;
  balances: boolean;
}

function ledgerIndex(ledgers: readonly Ledger[]): Map<string, Ledger> {
  return new Map(ledgers.map((l) => [l.code, l]));
}

export function allLines(entries: readonly JournalEntry[]): JournalLine[] {
  return entries.flatMap((e) => e.lines);
}

/**
 * Nets every ledger's lines.
 *
 * Opening balances are folded in as if they were journal lines, which is how
 * an opening-balance voucher behaves anyway -- it keeps one summing path
 * instead of two.
 */
export function ledgerBalances(
  entries: readonly JournalEntry[],
  ledgers: readonly Ledger[] = DEFAULT_LEDGERS,
): LedgerBalance[] {
  const index = ledgerIndex(ledgers);
  const lines = [
    ...ledgers.filter((l) => !isZero(l.openingBalance)).map(openingLine),
    ...allLines(entries),
  ];

  const byLedger = new Map<string, { debit: Decimal; credit: Decimal }>();

  for (const l of lines) {
    if (!index.has(l.ledger)) {
      throw new Error(
        `Journal line posts to ledger "${l.ledger}", which is not in the chart of accounts`,
      );
    }
    const acc = byLedger.get(l.ledger) ?? { debit: ZERO, credit: ZERO };
    byLedger.set(l.ledger, {
      debit: sum(acc.debit, l.debit),
      credit: sum(acc.credit, l.credit),
    });
  }

  // Chart order, not insertion order, so a statement reads the same way every
  // run and a snapshot assertion is stable.
  return ledgers
    .filter((l) => byLedger.has(l.code))
    .map((l) => {
      const { debit, credit } = byLedger.get(l.code)!;
      return {
        ledger: l.code,
        name: l.name,
        nature: l.nature,
        debit,
        credit,
        net: subtract(debit, credit),
      };
    });
}

export function trialBalance(
  entries: readonly JournalEntry[],
  ledgers: readonly Ledger[] = DEFAULT_LEDGERS,
): TrialBalance {
  const rows: TrialBalanceRow[] = ledgerBalances(entries, ledgers).map((b) => ({
    ledger: b.ledger,
    name: b.name,
    nature: b.nature,
    debit: b.net.isNegative() ? toAmount(0) : b.net,
    credit: b.net.isNegative() ? toAmount(b.net.negated()) : toAmount(0),
  }));

  const totalDebit = sum(...rows.map((r) => r.debit));
  const totalCredit = sum(...rows.map((r) => r.credit));
  const difference = subtract(totalDebit, totalCredit);

  return {
    rows,
    totalDebit,
    totalCredit,
    difference,
    ties: difference.isZero(),
  };
}

/**
 * A balance on its natural side: debit-positive for assets and expenses,
 * credit-positive for income, liabilities and equity.
 *
 * A negative result is meaningful, not an error: Sales Return carries a debit
 * balance inside Income, so it reports as negative income, which is exactly
 * how it should reduce turnover.
 */
export function naturalAmount(balance: LedgerBalance): Decimal {
  return balance.nature === 'ASSET' || balance.nature === 'EXPENSE'
    ? balance.net
    : toAmount(balance.net.negated());
}

function statementLines(
  balances: readonly LedgerBalance[],
  natures: readonly LedgerNature[],
): StatementLine[] {
  return balances
    .filter((b) => natures.includes(b.nature))
    .map((b) => ({
      ledger: b.ledger,
      name: b.name,
      amount: naturalAmount(b),
    }));
}

export function profitAndLoss(
  entries: readonly JournalEntry[],
  ledgers: readonly Ledger[] = DEFAULT_LEDGERS,
): ProfitAndLoss {
  const balances = ledgerBalances(entries, ledgers);
  const income = statementLines(balances, ['INCOME']);
  const expenses = statementLines(balances, ['EXPENSE']);
  const totalIncome = sum(...income.map((l) => l.amount));
  const totalExpenses = sum(...expenses.map((l) => l.amount));

  return {
    income,
    expenses,
    totalIncome,
    totalExpenses,
    netProfit: subtract(totalIncome, totalExpenses),
  };
}

export function balanceSheet(
  entries: readonly JournalEntry[],
  ledgers: readonly Ledger[] = DEFAULT_LEDGERS,
): BalanceSheet {
  const balances = ledgerBalances(entries, ledgers);
  const assets = statementLines(balances, ['ASSET']);
  const liabilities = statementLines(balances, ['LIABILITY']);
  const equity = statementLines(balances, ['EQUITY']);

  const totalAssets = sum(...assets.map((l) => l.amount));
  const totalLiabilities = sum(...liabilities.map((l) => l.amount));
  const totalEquity = sum(...equity.map((l) => l.amount));
  const { netProfit } = profitAndLoss(entries, ledgers);

  // The period's profit is not yet in a ledger -- it is only transferred to
  // capital at close -- so it has to appear on the funds side here or the
  // sheet cannot balance. This is the accounting identity, asserted rather
  // than assumed.
  const difference = subtract(
    totalAssets,
    sum(totalLiabilities, totalEquity, netProfit),
  );

  return {
    assets,
    liabilities,
    equity,
    totalAssets,
    totalLiabilities,
    totalEquity,
    netProfit,
    difference,
    balances: difference.isZero(),
  };
}

/** The balance of one ledger, for a targeted assertion. */
export function balanceOf(
  entries: readonly JournalEntry[],
  ledger: string,
  ledgers: readonly Ledger[] = DEFAULT_LEDGERS,
): Decimal {
  const found = ledgerBalances(entries, ledgers).find(
    (b) => b.ledger === ledger,
  );
  return found ? found.net : toAmount(0);
}
