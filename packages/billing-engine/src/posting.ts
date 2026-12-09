import {
  Decimal,
  MoneyInput,
  money,
  subtract,
  sum,
  toAmount,
  toFixedString,
} from './money';
import {
  DocumentType,
  EntrySourceType,
  JournalEntry,
  JournalLine,
  Side,
  VoucherType,
  dropZeroLines,
  isBalanced,
  line,
  totalCredit,
  totalDebit,
} from './ledger';

/**
 * The pure core of the posting engine.
 *
 * Why pure: roadmap section 4 requires one entry point, `postDocument`, which
 * refuses an unbalanced entry inside the same transaction as the document
 * write. That is two responsibilities, and only one of them needs a database.
 * This module does the part that decides *what* the journal entry is; the
 * Phase 0 persistence wrapper does the part that writes it and enforces
 * idempotency on `(tenantId, sourceType, sourceId, revision)`. Splitting them
 * is what lets the entire posting rulebook be unit-tested with no connection,
 * which section 2.5 says is the plan's biggest risk to retire first.
 *
 * Nothing here reads a clock, a database, or a global. Given the same
 * document and map it returns the same entry, every time.
 */

/**
 * A semantic role in an entry, resolved to a real ledger code by the posting
 * map.
 *
 * Rules are written against slots, not ledger codes, so a tenant with their
 * own Chart of Accounts changes one map rather than the rulebook. Section 4:
 * "driven by a posting map, not if-chains".
 */
export type PostingSlot =
  | 'sales'
  | 'salesReturn'
  | 'purchases'
  | 'purchaseReturn'
  | 'debtors'
  | 'creditors'
  | 'outputCgst'
  | 'outputSgst'
  | 'outputIgst'
  | 'outputCess'
  | 'inputCgst'
  | 'inputSgst'
  | 'inputIgst'
  | 'inputCess'
  | 'cash'
  | 'bank'
  | 'stock'
  | 'cogs'
  | 'roundOff';

/** Slot -> ledger code. Per-tenant configurable, stored as plain data. */
export type PostingMap = Record<PostingSlot, string>;

/**
 * The default map, against the codes in `chart-of-accounts.ts`. A tenant row
 * overrides individual entries; the engine never falls back to a hard-coded
 * ledger name.
 */
export const DEFAULT_POSTING_MAP: PostingMap = {
  sales: 'SALES',
  salesReturn: 'SALES_RETURN',
  purchases: 'PURCHASES',
  purchaseReturn: 'PURCHASE_RETURN',
  debtors: 'DEBTORS',
  creditors: 'CREDITORS',
  outputCgst: 'OUTPUT_CGST',
  outputSgst: 'OUTPUT_SGST',
  outputIgst: 'OUTPUT_IGST',
  outputCess: 'OUTPUT_CESS',
  inputCgst: 'INPUT_CGST',
  inputSgst: 'INPUT_SGST',
  inputIgst: 'INPUT_IGST',
  inputCess: 'INPUT_CESS',
  cash: 'CASH',
  bank: 'BANK',
  stock: 'STOCK_IN_HAND',
  cogs: 'COGS',
  roundOff: 'ROUND_OFF',
};

/** Where the money moved, for a receipt or a payment. */
export type Instrument = 'cash' | 'bank';

/** The per-line GST split, summed to document level. See roadmap F2. */
export interface TaxBreakup {
  cgst?: MoneyInput;
  sgst?: MoneyInput;
  igst?: MoneyInput;
  cess?: MoneyInput;
}

/**
 * What the engine needs to know about a source document, and nothing more.
 *
 * Deliberately *not* a Prisma `Invoice`: the caller flattens its document
 * into this, which keeps the rulebook independent of nine different line-item
 * models and makes a fixture document three lines of literal data.
 *
 * The invariant the caller must already have satisfied, from the Week 1 work
 * in `computeDocumentTotals`:
 *
 *     total === taxableValue + (all taxes) + roundOff
 *
 * `assertTotalsConsistent` checks it, and `postDocument` calls that check
 * before it builds anything -- a document whose own totals do not add up
 * cannot produce a balanced entry, and failing on the document gives a far
 * better error than failing on the journal.
 */
export interface PostingDocument {
  sourceType: DocumentType;
  sourceId: string;
  /** Document number for the voucher, e.g. INV-00042. */
  number: string;
  date: Date;
  /** Customer or supplier, carried onto the party line for ageing. */
  partyId?: string;
  narration?: string;
  /** Net of discount, before tax. Zero on a receipt or payment. */
  taxableValue?: MoneyInput;
  tax?: TaxBreakup;
  /** The rupee-rounding difference. May be either sign. Section 2.1. */
  roundOff?: MoneyInput;
  /** The rupee-rounded grand total the customer actually owes. */
  total?: MoneyInput;
  /** Amount settled, for PAYMENT_RECEIVED / PAYMENT_MADE. */
  settled?: MoneyInput;
  /** Required for PAYMENT_RECEIVED / PAYMENT_MADE. */
  instrument?: Instrument;
  /** Optional cost of goods relieved from stock. Posted only when present. */
  cogs?: MoneyInput;
  revision?: number;
}

/**
 * The named amounts a rule may refer to. Keeping these as strings rather than
 * callbacks keeps a rule serialisable -- a `PostingRule` row in Phase 0 is
 * literally this JSON.
 */
export type AmountKey =
  | 'taxableValue'
  | 'cgst'
  | 'sgst'
  | 'igst'
  | 'cess'
  | 'roundOff'
  | 'total'
  | 'settled'
  | 'cogs';

const AMOUNT_SELECTORS: Record<AmountKey, (d: PostingDocument) => Decimal> = {
  taxableValue: (d) => toAmount(d.taxableValue),
  cgst: (d) => toAmount(d.tax?.cgst),
  sgst: (d) => toAmount(d.tax?.sgst),
  igst: (d) => toAmount(d.tax?.igst),
  cess: (d) => toAmount(d.tax?.cess),
  roundOff: (d) => toAmount(d.roundOff),
  total: (d) => toAmount(d.total),
  settled: (d) => toAmount(d.settled),
  cogs: (d) => toAmount(d.cogs),
};

/**
 * `'instrument'` is a slot chosen by the document rather than fixed by the
 * rule, so one rule covers a cash receipt and a bank receipt.
 */
export type RuleTarget = PostingSlot | 'instrument';

/** One posting instruction: put this amount on this side of this slot. */
export interface PostingInstruction {
  target: RuleTarget;
  side: Side;
  amount: AmountKey;
  /** Attach the document's party to this line (debtor/creditor lines). */
  withParty?: boolean;
  /** Post only when the amount is present and non-zero. Default true. */
  skipIfZero?: boolean;
}

export interface PostingRule {
  voucherType: VoucherType;
  instructions: readonly PostingInstruction[];
  /** Amount keys the document must supply for this rule to be postable. */
  requires?: readonly AmountKey[];
  requiresInstrument?: boolean;
}

/**
 * The rulebook.
 *
 * Read each rule as the journal entry a bookkeeper would write by hand. The
 * round-off instruction is on the same side as the taxes because
 * `total = taxable + tax + roundOff`: on a sales invoice the debtor is
 * debited with the rounded total, so the round-off has to be credited to make
 * the two sides meet. When the difference is negative, `line()` flips it to a
 * debit, which is why there is no second rule for "rounded down".
 */
export const DEFAULT_POSTING_RULES: Record<DocumentType, PostingRule> = {
  SALES_INVOICE: {
    voucherType: 'SALES',
    requires: ['total', 'taxableValue'],
    instructions: [
      { target: 'debtors', side: 'DEBIT', amount: 'total', withParty: true },
      { target: 'sales', side: 'CREDIT', amount: 'taxableValue' },
      { target: 'outputCgst', side: 'CREDIT', amount: 'cgst' },
      { target: 'outputSgst', side: 'CREDIT', amount: 'sgst' },
      { target: 'outputIgst', side: 'CREDIT', amount: 'igst' },
      { target: 'outputCess', side: 'CREDIT', amount: 'cess' },
      { target: 'roundOff', side: 'CREDIT', amount: 'roundOff' },
      // Relieving stock is its own balanced pair, so it is safe to include
      // unconditionally: both lines drop out together when cogs is absent.
      { target: 'cogs', side: 'DEBIT', amount: 'cogs' },
      { target: 'stock', side: 'CREDIT', amount: 'cogs' },
    ],
  },

  PURCHASE_INVOICE: {
    voucherType: 'PURCHASE',
    requires: ['total', 'taxableValue'],
    instructions: [
      { target: 'purchases', side: 'DEBIT', amount: 'taxableValue' },
      { target: 'inputCgst', side: 'DEBIT', amount: 'cgst' },
      { target: 'inputSgst', side: 'DEBIT', amount: 'sgst' },
      { target: 'inputIgst', side: 'DEBIT', amount: 'igst' },
      { target: 'inputCess', side: 'DEBIT', amount: 'cess' },
      { target: 'roundOff', side: 'DEBIT', amount: 'roundOff' },
      { target: 'creditors', side: 'CREDIT', amount: 'total', withParty: true },
    ],
  },

  PAYMENT_RECEIVED: {
    voucherType: 'RECEIPT',
    requires: ['settled'],
    requiresInstrument: true,
    instructions: [
      { target: 'instrument', side: 'DEBIT', amount: 'settled' },
      { target: 'debtors', side: 'CREDIT', amount: 'settled', withParty: true },
    ],
  },

  PAYMENT_MADE: {
    voucherType: 'PAYMENT',
    requires: ['settled'],
    requiresInstrument: true,
    instructions: [
      { target: 'creditors', side: 'DEBIT', amount: 'settled', withParty: true },
      { target: 'instrument', side: 'CREDIT', amount: 'settled' },
    ],
  },

  // A credit note is a sales invoice run backwards, with the debit landing in
  // Sales Return rather than reducing Sales, so turnover stays auditable.
  CREDIT_NOTE: {
    voucherType: 'CREDIT_NOTE',
    requires: ['total', 'taxableValue'],
    instructions: [
      { target: 'salesReturn', side: 'DEBIT', amount: 'taxableValue' },
      { target: 'outputCgst', side: 'DEBIT', amount: 'cgst' },
      { target: 'outputSgst', side: 'DEBIT', amount: 'sgst' },
      { target: 'outputIgst', side: 'DEBIT', amount: 'igst' },
      { target: 'outputCess', side: 'DEBIT', amount: 'cess' },
      { target: 'roundOff', side: 'DEBIT', amount: 'roundOff' },
      { target: 'debtors', side: 'CREDIT', amount: 'total', withParty: true },
      { target: 'stock', side: 'DEBIT', amount: 'cogs' },
      { target: 'cogs', side: 'CREDIT', amount: 'cogs' },
    ],
  },

  DEBIT_NOTE: {
    voucherType: 'DEBIT_NOTE',
    requires: ['total', 'taxableValue'],
    instructions: [
      { target: 'creditors', side: 'DEBIT', amount: 'total', withParty: true },
      { target: 'purchaseReturn', side: 'CREDIT', amount: 'taxableValue' },
      { target: 'inputCgst', side: 'CREDIT', amount: 'cgst' },
      { target: 'inputSgst', side: 'CREDIT', amount: 'sgst' },
      { target: 'inputIgst', side: 'CREDIT', amount: 'igst' },
      { target: 'inputCess', side: 'CREDIT', amount: 'cess' },
      { target: 'roundOff', side: 'CREDIT', amount: 'roundOff' },
    ],
  },
};

/** Thrown when an entry would not balance. Never caught by the engine. */
export class UnbalancedEntryError extends Error {
  constructor(
    // Widened from `DocumentType`: a reversal or an opening-balance entry can
    // be unbalanced too, and those are not document-sourced.
    readonly sourceType: EntrySourceType,
    readonly sourceId: string,
    readonly debit: Decimal,
    readonly credit: Decimal,
    readonly lines: readonly JournalLine[],
  ) {
    super(
      `Refusing to post ${sourceType} ${sourceId}: debits ${toFixedString(
        debit,
      )} != credits ${toFixedString(credit)} ` +
        `(difference ${toFixedString(subtract(debit, credit))})`,
    );
    this.name = 'UnbalancedEntryError';
  }
}

/** Thrown when the document's own totals do not add up. */
export class InconsistentTotalsError extends Error {
  constructor(sourceType: DocumentType, sourceId: string, message: string) {
    super(`${sourceType} ${sourceId}: ${message}`);
    this.name = 'InconsistentTotalsError';
  }
}

export class PostingConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PostingConfigurationError';
  }
}

/** Sum of the document's tax breakup, at amount scale. */
export function taxTotal(tax: TaxBreakup | undefined): Decimal {
  return sum(tax?.cgst, tax?.sgst, tax?.igst, tax?.cess);
}

/**
 * Checks `total === taxableValue + taxes + roundOff` exactly, and that the
 * round-off is within the half-rupee a rupee rounding can produce.
 *
 * The second check is cheap insurance against the live bug in section 2.1
 * reappearing as a plug: if a caller ever starts stuffing an arbitrary
 * difference into `roundOff` to force a balance, this fails loudly instead of
 * quietly booking it to the P&L.
 */
export function assertTotalsConsistent(doc: PostingDocument): void {
  const settlementOnly =
    doc.sourceType === 'PAYMENT_RECEIVED' || doc.sourceType === 'PAYMENT_MADE';
  if (settlementOnly) return;

  const expected = sum(doc.taxableValue, taxTotal(doc.tax), doc.roundOff);
  const total = toAmount(doc.total);

  if (!expected.equals(total)) {
    throw new InconsistentTotalsError(
      doc.sourceType,
      doc.sourceId,
      `total ${toFixedString(total)} != taxable ${toFixedString(
        doc.taxableValue,
      )} + tax ${toFixedString(taxTotal(doc.tax))} + roundOff ${toFixedString(
        doc.roundOff,
      )}`,
    );
  }

  const roundOff = toAmount(doc.roundOff);
  if (roundOff.abs().greaterThan(money('0.50'))) {
    throw new InconsistentTotalsError(
      doc.sourceType,
      doc.sourceId,
      `roundOff ${toFixedString(roundOff)} exceeds half a rupee, so it is not a rupee rounding`,
    );
  }
}

function resolveSlot(target: RuleTarget, doc: PostingDocument): PostingSlot {
  if (target !== 'instrument') return target;
  if (!doc.instrument) {
    throw new PostingConfigurationError(
      `${doc.sourceType} ${doc.sourceId} needs an instrument (cash or bank)`,
    );
  }
  return doc.instrument;
}

export interface PostDocumentOptions {
  map?: PostingMap;
  rules?: Record<DocumentType, PostingRule>;
}

/**
 * Turns a document into the balanced journal entry it should produce.
 *
 * Pure: no I/O, no clock, no database. Throws rather than returning an
 * unbalanced entry, so every `JournalEntry` in the system is balanced by
 * construction.
 */
export function postDocument(
  doc: PostingDocument,
  options: PostDocumentOptions = {},
): JournalEntry {
  const map = options.map ?? DEFAULT_POSTING_MAP;
  const rules = options.rules ?? DEFAULT_POSTING_RULES;
  const rule = rules[doc.sourceType];

  if (!rule) {
    throw new PostingConfigurationError(
      `No posting rule for document type ${doc.sourceType}`,
    );
  }

  assertTotalsConsistent(doc);

  if (rule.requiresInstrument && !doc.instrument) {
    throw new PostingConfigurationError(
      `${doc.sourceType} ${doc.sourceId} needs an instrument (cash or bank)`,
    );
  }

  for (const key of rule.requires ?? []) {
    const value = AMOUNT_SELECTORS[key](doc);
    if (value.isZero()) {
      throw new PostingConfigurationError(
        `${doc.sourceType} ${doc.sourceId} is missing a non-zero ${key}`,
      );
    }
  }

  const built: JournalLine[] = [];

  for (const instruction of rule.instructions) {
    const amount = AMOUNT_SELECTORS[instruction.amount](doc);
    const skipIfZero = instruction.skipIfZero ?? true;
    if (skipIfZero && amount.isZero()) continue;

    const slot = resolveSlot(instruction.target, doc);
    const ledger = map[slot];
    if (!ledger) {
      throw new PostingConfigurationError(
        `Posting map has no ledger for slot "${slot}"`,
      );
    }

    built.push(
      line(ledger, instruction.side, amount, {
        ...(instruction.withParty && doc.partyId
          ? { partyId: doc.partyId }
          : {}),
      }),
    );
  }

  const lines = dropZeroLines(built);

  if (lines.length === 0) {
    throw new PostingConfigurationError(
      `${doc.sourceType} ${doc.sourceId} produced no journal lines`,
    );
  }

  const debit = totalDebit(lines);
  const creditSide = totalCredit(lines);

  // The guarantee the whole engine rests on. Exact Decimal comparison, never
  // an epsilon: an epsilon is how a Trial Balance acquires a residual.
  if (!isBalanced(lines)) {
    throw new UnbalancedEntryError(
      doc.sourceType,
      doc.sourceId,
      debit,
      creditSide,
      lines,
    );
  }

  return {
    voucher: {
      type: rule.voucherType,
      number: doc.number,
      date: doc.date,
      ...(doc.narration ? { narration: doc.narration } : {}),
    },
    sourceType: doc.sourceType,
    sourceId: doc.sourceId,
    revision: doc.revision ?? 1,
    lines,
    totalDebit: debit,
    totalCredit: creditSide,
  };
}

/** Convenience for a fixture or a backfill: posts many documents in order. */
export function postDocuments(
  docs: readonly PostingDocument[],
  options: PostDocumentOptions = {},
): JournalEntry[] {
  return docs.map((doc) => postDocument(doc, options));
}
