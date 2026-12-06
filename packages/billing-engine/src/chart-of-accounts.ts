import { Ledger, LedgerGroup, LedgerNature } from './ledger';

/**
 * The default Indian Chart of Accounts seeded for a new tenant.
 *
 * ---------------------------------------------------------------------------
 * NOT YET CA-REVIEWED. Roadmap risk R6.
 *
 * This chart was written by an engineer from the shape of Tally's default
 * groups and from what the GST ledgers have to be for a return to be
 * derivable. It has NOT been reviewed by a practising chartered accountant.
 * Nothing in Phase 1 -- in particular no tenant-visible Balance Sheet and no
 * backfill of the live 139 invoices -- may depend on it until it has been.
 * The specific questions to put to the CA are listed at the bottom of this
 * file.
 * ---------------------------------------------------------------------------
 *
 * Why this is data and not code: the posting map (see `posting.ts`) refers to
 * ledgers by `code`, so a tenant can rename or re-group any ledger without
 * touching the engine, and a tenant with a different chart can point the same
 * posting map at their own codes. Section 4 requires exactly this -- "driven
 * by a posting map, not if-chains".
 */

/** Primary groups, then the sub-groups an Indian SMB actually sees. */
export const DEFAULT_LEDGER_GROUPS: readonly LedgerGroup[] = [
  // --- Primary ---------------------------------------------------------
  { code: 'ASSETS', name: 'Assets', nature: 'ASSET', parent: null, reserved: true },
  {
    code: 'LIABILITIES',
    name: 'Liabilities',
    nature: 'LIABILITY',
    parent: null,
    reserved: true,
  },
  {
    code: 'CAPITAL',
    name: "Capital Account",
    nature: 'EQUITY',
    parent: null,
    reserved: true,
  },
  { code: 'INCOME', name: 'Income', nature: 'INCOME', parent: null, reserved: true },
  {
    code: 'EXPENSES',
    name: 'Expenses',
    nature: 'EXPENSE',
    parent: null,
    reserved: true,
  },

  // --- Assets ----------------------------------------------------------
  {
    code: 'CURRENT_ASSETS',
    name: 'Current Assets',
    nature: 'ASSET',
    parent: 'ASSETS',
    reserved: true,
  },
  {
    code: 'FIXED_ASSETS',
    name: 'Fixed Assets',
    nature: 'ASSET',
    parent: 'ASSETS',
  },
  {
    code: 'SUNDRY_DEBTORS',
    name: 'Sundry Debtors',
    nature: 'ASSET',
    parent: 'CURRENT_ASSETS',
    reserved: true,
  },
  {
    code: 'CASH_IN_HAND',
    name: 'Cash-in-Hand',
    nature: 'ASSET',
    parent: 'CURRENT_ASSETS',
    reserved: true,
  },
  {
    code: 'BANK_ACCOUNTS',
    name: 'Bank Accounts',
    nature: 'ASSET',
    parent: 'CURRENT_ASSETS',
    reserved: true,
  },
  {
    code: 'STOCK_GROUP',
    name: 'Stock-in-Hand',
    nature: 'ASSET',
    parent: 'CURRENT_ASSETS',
    reserved: true,
  },
  {
    // Input GST is recoverable credit, i.e. an asset -- it is money the
    // government owes the tenant. Output GST is a liability. Tally puts both
    // under one "Duties & Taxes" group under Current Liabilities, which makes
    // the Balance Sheet net them off. We keep them in separate groups with
    // honest natures so the statements never net a receivable against a
    // payable. This is one of the questions for the CA (Q2 below).
    code: 'INPUT_TAX_CREDIT',
    name: 'Input Tax Credit',
    nature: 'ASSET',
    parent: 'CURRENT_ASSETS',
    reserved: true,
  },

  // --- Liabilities -----------------------------------------------------
  {
    code: 'CURRENT_LIABILITIES',
    name: 'Current Liabilities',
    nature: 'LIABILITY',
    parent: 'LIABILITIES',
    reserved: true,
  },
  {
    code: 'SUNDRY_CREDITORS',
    name: 'Sundry Creditors',
    nature: 'LIABILITY',
    parent: 'CURRENT_LIABILITIES',
    reserved: true,
  },
  {
    code: 'DUTIES_AND_TAXES',
    name: 'Duties & Taxes',
    nature: 'LIABILITY',
    parent: 'CURRENT_LIABILITIES',
    reserved: true,
  },
  {
    code: 'LOANS',
    name: 'Loans (Liability)',
    nature: 'LIABILITY',
    parent: 'LIABILITIES',
  },

  // --- Income ----------------------------------------------------------
  {
    code: 'DIRECT_INCOME',
    name: 'Direct Income',
    nature: 'INCOME',
    parent: 'INCOME',
    reserved: true,
  },
  {
    code: 'INDIRECT_INCOME',
    name: 'Indirect Income',
    nature: 'INCOME',
    parent: 'INCOME',
  },

  // --- Expenses --------------------------------------------------------
  {
    code: 'DIRECT_EXPENSES',
    name: 'Direct Expenses',
    nature: 'EXPENSE',
    parent: 'EXPENSES',
    reserved: true,
  },
  {
    code: 'INDIRECT_EXPENSES',
    name: 'Indirect Expenses',
    nature: 'EXPENSE',
    parent: 'EXPENSES',
    reserved: true,
  },
];

/**
 * The ledgers the engine itself posts to. Every `code` here appears in
 * `DEFAULT_POSTING_MAP` in `posting.ts`; the two are asserted consistent by
 * the test suite, so deleting a ledger here fails a test rather than
 * producing a runtime posting error in front of a user.
 */
export const DEFAULT_LEDGERS: readonly Ledger[] = [
  // Trading
  {
    code: 'SALES',
    name: 'Sales Account',
    group: 'DIRECT_INCOME',
    nature: 'INCOME',
    reserved: true,
  },
  {
    // Sales Return sits under Income, not Expenses, because it is a
    // deduction from revenue: its debit balance must reduce turnover on the
    // P&L, not inflate costs. Same reasoning, mirrored, for Purchase Return.
    code: 'SALES_RETURN',
    name: 'Sales Return',
    group: 'DIRECT_INCOME',
    nature: 'INCOME',
    reserved: true,
  },
  {
    code: 'PURCHASES',
    name: 'Purchase Account',
    group: 'DIRECT_EXPENSES',
    nature: 'EXPENSE',
    reserved: true,
  },
  {
    code: 'PURCHASE_RETURN',
    name: 'Purchase Return',
    group: 'DIRECT_EXPENSES',
    nature: 'EXPENSE',
    reserved: true,
  },
  {
    code: 'COGS',
    name: 'Cost of Goods Sold',
    group: 'DIRECT_EXPENSES',
    nature: 'EXPENSE',
    reserved: true,
  },

  // Parties
  {
    code: 'DEBTORS',
    name: 'Sundry Debtors (Control)',
    group: 'SUNDRY_DEBTORS',
    nature: 'ASSET',
    isPartyLedger: true,
    reserved: true,
  },
  {
    code: 'CREDITORS',
    name: 'Sundry Creditors (Control)',
    group: 'SUNDRY_CREDITORS',
    nature: 'LIABILITY',
    isPartyLedger: true,
    reserved: true,
  },

  // Output GST -- liability
  {
    code: 'OUTPUT_CGST',
    name: 'Output CGST',
    group: 'DUTIES_AND_TAXES',
    nature: 'LIABILITY',
    reserved: true,
  },
  {
    code: 'OUTPUT_SGST',
    name: 'Output SGST',
    group: 'DUTIES_AND_TAXES',
    nature: 'LIABILITY',
    reserved: true,
  },
  {
    code: 'OUTPUT_IGST',
    name: 'Output IGST',
    group: 'DUTIES_AND_TAXES',
    nature: 'LIABILITY',
    reserved: true,
  },
  {
    code: 'OUTPUT_CESS',
    name: 'Output Cess',
    group: 'DUTIES_AND_TAXES',
    nature: 'LIABILITY',
    reserved: true,
  },

  // Input GST -- recoverable, so an asset
  {
    code: 'INPUT_CGST',
    name: 'Input CGST',
    group: 'INPUT_TAX_CREDIT',
    nature: 'ASSET',
    reserved: true,
  },
  {
    code: 'INPUT_SGST',
    name: 'Input SGST',
    group: 'INPUT_TAX_CREDIT',
    nature: 'ASSET',
    reserved: true,
  },
  {
    code: 'INPUT_IGST',
    name: 'Input IGST',
    group: 'INPUT_TAX_CREDIT',
    nature: 'ASSET',
    reserved: true,
  },
  {
    code: 'INPUT_CESS',
    name: 'Input Cess',
    group: 'INPUT_TAX_CREDIT',
    nature: 'ASSET',
    reserved: true,
  },

  // Money
  {
    code: 'CASH',
    name: 'Cash',
    group: 'CASH_IN_HAND',
    nature: 'ASSET',
    reserved: true,
  },
  {
    code: 'BANK',
    name: 'Bank Account',
    group: 'BANK_ACCOUNTS',
    nature: 'ASSET',
    reserved: true,
  },
  {
    code: 'STOCK_IN_HAND',
    name: 'Stock-in-Hand',
    group: 'STOCK_GROUP',
    nature: 'ASSET',
    reserved: true,
  },

  // Equity
  {
    code: 'CAPITAL_ACCOUNT',
    name: "Proprietor's Capital Account",
    group: 'CAPITAL',
    nature: 'EQUITY',
    reserved: true,
  },

  /**
   * Round Off is mandatory, not optional -- roadmap section 2.1.
   *
   * The grand total on an Indian bill is rounded to the rupee while the
   * taxable value and the tax are kept to paise. Under double entry that
   * difference has to land somewhere or the entry will not balance, and it is
   * not revenue. It is booked here, to at most 50 paise per document, either
   * side. Grouping it under Indirect Expenses means a credit balance shows as
   * a negative expense, which is the convention a CA expects.
   */
  {
    code: 'ROUND_OFF',
    name: 'Round Off',
    group: 'INDIRECT_EXPENSES',
    nature: 'EXPENSE',
    reserved: true,
  },
];

/** The default chart, as one seedable value. */
export const DEFAULT_CHART_OF_ACCOUNTS = {
  groups: DEFAULT_LEDGER_GROUPS,
  ledgers: DEFAULT_LEDGERS,
} as const;

export function findLedger(
  code: string,
  ledgers: readonly Ledger[] = DEFAULT_LEDGERS,
): Ledger {
  const found = ledgers.find((l) => l.code === code);
  if (!found) throw new Error(`Unknown ledger: ${code}`);
  return found;
}

export function natureOf(
  code: string,
  ledgers: readonly Ledger[] = DEFAULT_LEDGERS,
): LedgerNature {
  return findLedger(code, ledgers).nature;
}

/**
 * Structural checks on a chart: unique codes, every ledger's group exists,
 * every group's parent exists, and a ledger's cached `nature` matches its
 * group's. Returns the problems rather than throwing, so a seeding script can
 * report all of them at once.
 */
export function validateChartOfAccounts(
  chart: {
    groups: readonly LedgerGroup[];
    ledgers: readonly Ledger[];
  } = DEFAULT_CHART_OF_ACCOUNTS,
): string[] {
  const problems: string[] = [];
  const groups = new Map(chart.groups.map((g) => [g.code, g]));

  if (groups.size !== chart.groups.length) {
    problems.push('Duplicate group codes');
  }
  if (new Set(chart.ledgers.map((l) => l.code)).size !== chart.ledgers.length) {
    problems.push('Duplicate ledger codes');
  }

  for (const group of chart.groups) {
    if (group.parent !== null && !groups.has(group.parent)) {
      problems.push(`Group ${group.code} has unknown parent ${group.parent}`);
      continue;
    }
    if (group.parent !== null) {
      const parent = groups.get(group.parent)!;
      if (parent.nature !== group.nature) {
        problems.push(
          `Group ${group.code} nature ${group.nature} differs from parent ${parent.code} nature ${parent.nature}`,
        );
      }
    }
  }

  for (const ledger of chart.ledgers) {
    const group = groups.get(ledger.group);
    if (!group) {
      problems.push(`Ledger ${ledger.code} has unknown group ${ledger.group}`);
      continue;
    }
    if (group.nature !== ledger.nature) {
      problems.push(
        `Ledger ${ledger.code} nature ${ledger.nature} differs from group ${group.code} nature ${group.nature}`,
      );
    }
  }

  return problems;
}

/**
 * Open questions for the practising CA, before Phase 1 depends on this chart
 * (roadmap risk R6):
 *
 * Q1. Sales Return / Purchase Return are modelled as deductions inside
 *     Direct Income / Direct Expenses rather than as separate expense and
 *     income heads. Confirm this is how the P&L should present them, and
 *     whether a credit note against an inter-state invoice needs its own
 *     head for GSTR-1 table 9B.
 * Q2. Input GST is grouped as an asset (Input Tax Credit) rather than under
 *     Duties & Taxes with the output taxes as Tally does. That stops the
 *     Balance Sheet netting a receivable against a payable, but it differs
 *     from what a Tally-trained user will expect to see. Which presentation
 *     do we ship?
 * Q3. Round Off is under Indirect Expenses, so a credit balance appears as a
 *     negative expense. Should it instead be split into Round Off (Income)
 *     and Round Off (Expense)?
 * Q4. Is a single Debtors / Creditors control ledger with a party dimension
 *     on each line acceptable, or must each party be its own ledger under
 *     Sundry Debtors as in Tally? This decides the schema, so it is the most
 *     expensive question to get wrong.
 * Q5. Stock-in-Hand and COGS are present but nothing posts to them until the
 *     valuation method is chosen (F3). FIFO or weighted average?
 * Q6. Does this chart need TDS/TCS payable and receivable heads in Phase 1,
 *     or can they wait for Phase 2 with the rest of the tax work?
 */
