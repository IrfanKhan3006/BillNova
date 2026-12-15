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
    // Its own group rather than a ledger under Cash-in-Hand, because a
    // cheque in the drawer is not cash: it is a promise that has not been
    // honoured yet, and roughly one in a hundred bounces. A reader totalling
    // Cash-in-Hand is asking how much money is physically on the premises,
    // and a cheque would be the wrong answer to that question. Tally keeps
    // the same separation for the same reason.
    code: 'CHEQUES_IN_HAND',
    name: 'Cheques-in-Hand',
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
 * The default ledgers.
 *
 * Two kinds live here, and the difference matters. **Engine-posted** ledgers
 * are named by `DEFAULT_POSTING_MAP` in `posting.ts` and are written
 * automatically when a document posts; the test suite asserts that every slot
 * the map uses has a ledger, so deleting one fails a test rather than
 * producing a runtime posting error in front of a user. **Operational**
 * ledgers -- the expense heads below -- are never chosen by the engine. A
 * person picks one when they record an expense, which is why they are not
 * `reserved`: a tenant may regroup Freight from indirect to direct, and only
 * they know which it is for their trade.
 *
 * The invariant runs one way only, deliberately: every posting slot must have
 * a ledger, but not every ledger need be a posting slot. The reverse would
 * forbid exactly the operational heads a working chart needs.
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
    /**
     * Closing stock, on the credit side of the Trading Account.
     *
     * INCOME nature, which looks odd next to "Stock-in-Hand" until you see
     * what it is for: it is not income, it is the *reversal* of purchases
     * that have not yet been sold. On a nature-driven P&L a credit of INCOME
     * nature is exactly the right arithmetic -- gross profit rises by the
     * value of unsold goods -- and it keeps the Purchase Account showing the
     * year's gross purchases, which is what a CA will ask to see. Crediting
     * PURCHASES directly would give the same profit and lose that.
     */
    code: 'CLOSING_STOCK',
    name: 'Closing Stock',
    group: 'DIRECT_INCOME',
    nature: 'INCOME',
    reserved: true,
  },
  {
    /**
     * Last period's closing stock, charged to this one.
     *
     * The mirror of the above, and the reason the entry is reversed rather
     * than left standing: goods on the shelf on 31 March are a cost of the
     * year in which they are sold, not of the year in which they were bought.
     */
    code: 'OPENING_STOCK',
    name: 'Opening Stock',
    group: 'DIRECT_EXPENSES',
    nature: 'EXPENSE',
    reserved: true,
  },
  {
    /**
     * Realised and unrealised exchange gains (roadmap Phase 4).
     *
     * INDIRECT_INCOME, not sales. A rupee that arrives because the rupee
     * weakened between invoice and payment is not revenue: the sale was the
     * invoice, the GST was charged on the invoice, and adding the difference
     * to Sales would make the P&L disagree with a GSTR-1 already filed, for no
     * visible reason. AS 11 / Ind AS 21 put it in the P&L as its own line, and
     * its own line is what an auditor looks for.
     */
    code: 'EXCHANGE_GAIN',
    name: 'Exchange Gain',
    group: 'INDIRECT_INCOME',
    nature: 'INCOME',
    reserved: true,
  },
  {
    /** The mirror of the above. See the note there. */
    code: 'EXCHANGE_LOSS',
    name: 'Exchange Loss',
    group: 'INDIRECT_EXPENSES',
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
    // Where a cheque sits between being received and being credited. It is
    // reserved because the cheque lifecycle posts to it and nothing else
    // should: a user who could post here by hand could leave a balance that
    // no cheque explains.
    code: 'CHEQUES_IN_HAND',
    name: 'Cheques-in-Hand',
    group: 'CHEQUES_IN_HAND',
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


  // --- Operating expense heads (Phase 3) -------------------------------
  //
  // WHY THESE EXIST
  // Before Phase 3, exactly one of twenty seeded ledgers sat in an expense
  // group -- ROUND_OFF, above. The groups were there and all but empty, so a
  // tenant recording rent had nothing to debit. An expense document without
  // an expense chart is a form with an empty dropdown.
  //
  // NONE OF THESE IS `reserved`
  // The engine never selects one; a person does, when they record the
  // expense. So a tenant may rename them, regroup them, or switch off the
  // ones their trade does not use. The direct/indirect split below is the one
  // judgement in the list, and it is the one most likely to need moving --
  // see the note on freight.
  //
  // THE DIRECT/INDIRECT SPLIT IS NOT COSMETIC
  // Direct expenses sit above gross profit and indirect ones below it, so
  // misfiling a head misstates gross margin while leaving net profit right.
  // That is a difference a CA will query and a P&L reader will not notice,
  // which is why each placement below carries its reason.

  // Direct: part of the cost of getting goods into saleable condition, so
  // they belong above gross profit.
  /// Inward freight is part of what the goods cost, so it is direct. Freight
  /// *outward* is a cost of selling and is indirect -- they are two ledgers
  /// below for that reason, and merging them is the most common error here.
  {
    code: 'FREIGHT_INWARD',
    name: 'Freight & Carriage Inward',
    group: 'DIRECT_EXPENSES',
    nature: 'EXPENSE',
  },
  /// Direct where packing is part of making the goods saleable. A trader who
  /// only packs for dispatch should regroup this to indirect.
  {
    code: 'PACKING_CHARGES',
    name: 'Packing Charges',
    group: 'DIRECT_EXPENSES',
    nature: 'EXPENSE',
  },
  /// Direct for a manufacturer. A trading business has no production to power
  /// and should regroup this, or use Electricity below instead.
  {
    code: 'POWER_AND_FUEL',
    name: 'Power & Fuel',
    group: 'DIRECT_EXPENSES',
    nature: 'EXPENSE',
  },
  /// Labour that works on the goods. Office and management pay is Salaries,
  /// below, and the distinction is the same one as freight: it moves gross
  /// profit.
  {
    code: 'DIRECT_WAGES',
    name: 'Wages',
    group: 'DIRECT_EXPENSES',
    nature: 'EXPENSE',
  },
  {
    code: 'LOADING_UNLOADING',
    name: 'Loading & Unloading',
    group: 'DIRECT_EXPENSES',
    nature: 'EXPENSE',
  },

  // Indirect: the cost of running the business, below gross profit.
  {
    code: 'RENT',
    name: 'Rent',
    group: 'INDIRECT_EXPENSES',
    nature: 'EXPENSE',
  },
  /// Office, sales and management pay. See DIRECT_WAGES.
  {
    code: 'SALARIES',
    name: 'Salaries',
    group: 'INDIRECT_EXPENSES',
    nature: 'EXPENSE',
  },
  {
    code: 'ELECTRICITY',
    name: 'Electricity Charges',
    group: 'INDIRECT_EXPENSES',
    nature: 'EXPENSE',
  },
  {
    code: 'TELEPHONE_INTERNET',
    name: 'Telephone & Internet',
    group: 'INDIRECT_EXPENSES',
    nature: 'EXPENSE',
  },
  /// A cost of selling, not of the goods. See FREIGHT_INWARD.
  {
    code: 'FREIGHT_OUTWARD',
    name: 'Freight Outward',
    group: 'INDIRECT_EXPENSES',
    nature: 'EXPENSE',
  },
  /// Kept separate from interest: bank charges usually carry GST and interest
  /// does not, so an expense that claims input credit must not be mixed with
  /// one that cannot.
  {
    code: 'BANK_CHARGES',
    name: 'Bank Charges',
    group: 'INDIRECT_EXPENSES',
    nature: 'EXPENSE',
  },
  /// Interest is exempt from GST, so no input credit arises. See BANK_CHARGES.
  {
    code: 'INTEREST_PAID',
    name: 'Interest Paid',
    group: 'INDIRECT_EXPENSES',
    nature: 'EXPENSE',
  },
  /// The head most likely to attract TDS under 194J. Phase 2 deferred TDS with
  /// a recorded trigger; when it arrives it attaches to heads like this one.
  {
    code: 'PROFESSIONAL_FEES',
    name: 'Professional & Legal Fees',
    group: 'INDIRECT_EXPENSES',
    nature: 'EXPENSE',
  },
  /// Revenue repairs only. Work that lengthens an asset's life is capital and
  /// belongs in Fixed Assets, not here -- a distinction that decides whether
  /// the amount hits this year's profit or is depreciated over several.
  {
    code: 'REPAIRS_MAINTENANCE',
    name: 'Repairs & Maintenance',
    group: 'INDIRECT_EXPENSES',
    nature: 'EXPENSE',
  },
  {
    code: 'PRINTING_STATIONERY',
    name: 'Printing & Stationery',
    group: 'INDIRECT_EXPENSES',
    nature: 'EXPENSE',
  },
  {
    code: 'TRAVEL_CONVEYANCE',
    name: 'Travelling & Conveyance',
    group: 'INDIRECT_EXPENSES',
    nature: 'EXPENSE',
  },
  {
    code: 'ADVERTISEMENT',
    name: 'Advertisement & Marketing',
    group: 'INDIRECT_EXPENSES',
    nature: 'EXPENSE',
  },
  {
    code: 'INSURANCE',
    name: 'Insurance',
    group: 'INDIRECT_EXPENSES',
    nature: 'EXPENSE',
  },
  /// Municipal and statutory levies that are an expense. NOT for GST: output
  /// tax is a liability and input tax is an asset, both under Duties & Taxes.
  /// Booking GST here would overstate expenses and lose the credit.
  {
    code: 'RATES_AND_TAXES',
    name: 'Rates & Taxes',
    group: 'INDIRECT_EXPENSES',
    nature: 'EXPENSE',
  },
  {
    code: 'COMMISSION_PAID',
    name: 'Commission Paid',
    group: 'INDIRECT_EXPENSES',
    nature: 'EXPENSE',
  },
  {
    code: 'OFFICE_EXPENSES',
    name: 'Office Expenses',
    group: 'INDIRECT_EXPENSES',
    nature: 'EXPENSE',
  },
  /// A real head, not a dumping ground: anything recurring here deserves its
  /// own ledger, and a large balance in it is a sign the chart needs one.
  {
    code: 'MISC_EXPENSES',
    name: 'Miscellaneous Expenses',
    group: 'INDIRECT_EXPENSES',
    nature: 'EXPENSE',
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
