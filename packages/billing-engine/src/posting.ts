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
  | 'chequesInHand'
  | 'stock'
  | 'closingStock'
  | 'openingStock'
  | 'cogs'
  | 'exchangeGain'
  | 'exchangeLoss'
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
  chequesInHand: 'CHEQUES_IN_HAND',
  stock: 'STOCK_IN_HAND',
  closingStock: 'CLOSING_STOCK',
  openingStock: 'OPENING_STOCK',
  cogs: 'COGS',
  exchangeGain: 'EXCHANGE_GAIN',
  exchangeLoss: 'EXCHANGE_LOSS',
  roundOff: 'ROUND_OFF',
};

/** Where the money moved, for a receipt or a payment. */
/**
 * What the money actually sat in. `chequesInHand` is here because a cheque
 * received is neither cash nor bank until the bank agrees -- see the
 * CHEQUE_CLEARED rule below.
 */
export type Instrument = 'cash' | 'bank' | 'chequesInHand';

/**
 * How an expense was settled.
 *
 * Separate from `Instrument` rather than an extension of it, because a receipt
 * or a payment cannot be "on credit" -- those documents exist precisely
 * because money moved. Widening `Instrument` would let a receipt claim a
 * settlement that cannot happen, and the type would stop saying anything.
 */
export type Settlement = 'cash' | 'bank' | 'credit';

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
  /**
   * The part of the business this document belongs to, as a cost centre's
   * code.
   *
   * WHY IT GOES ON EVERY LINE AND NOT JUST THE EXPENSE LINE
   *
   * The obvious thing is to tag only the line that carries the cost, since
   * that is the figure a cost-centre report adds up. But then the entry no
   * longer balances *within* the centre -- it has a debit tagged Marketing
   * and a credit tagged nothing -- and any report that filters the journal by
   * centre and checks that it balances would find it broken. Tagging every
   * line keeps each centre's slice of the journal a balanced set of entries
   * in its own right, which is what makes a per-centre P&L possible at all.
   */
  costCentre?: string;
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
  /**
   * The realised exchange difference on settling a foreign-currency document,
   * as a POSITIVE amount in exactly one of the two fields.
   *
   * Two fields and not one signed field, deliberately. `line()` flips a
   * negative amount to the other side of the same ledger, which is right for a
   * round-off and catastrophic here: a loss would post as a debit to Exchange
   * *Gain*, and the P&L would show a gain account with a debit balance that
   * nets correctly and reads as nonsense. Two non-negative fields make the
   * head a property of which one the caller filled in.
   *
   * The caller decides which: the same positive difference from
   * `settlementDifference` is a gain on a receivable and a loss on a payable.
   */
  exchangeGain?: MoneyInput;
  exchangeLoss?: MoneyInput;
  /**
   * The expense head to debit, as a ledger *code*, for an EXPENSE document.
   *
   * A code and not a slot, which is the whole point. Every other debit in this
   * engine is a fixed role -- sales, purchases, a tax head -- so the posting
   * map can name it once per tenant. An expense is the opposite: the head is
   * the thing the person is choosing when they record it, out of however many
   * heads their chart has. A slot per expense head would mean a posting map
   * that grows every time a tenant adds "Diwali Gifts".
   */
  expenseLedgerCode?: string;
  /** How an EXPENSE was settled: cash, bank, or left payable. */
  settlement?: Settlement;
  /**
   * Which bank account the money moved through, as a ledger *code*.
   *
   * Optional, and absent means the generic `bank` slot -- which is what every
   * payment written before bank accounts existed used, so their history stays
   * where it was put. When present it replaces the slot, so a receipt into
   * HDFC debits the HDFC ledger and the Balance Sheet shows that account
   * rising rather than a single "Bank" line.
   *
   * Only consulted where the money actually moved through a bank: an
   * `instrument` or `settlement` that resolved to cash ignores it, so a caller
   * that always passes the tenant's default account cannot accidentally book a
   * cash payment into a bank.
   */
  bankLedgerCode?: string;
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
  | 'settledWithExchange'
  | 'settledLessExchange'
  | 'exchangeGain'
  | 'exchangeLoss'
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
  /**
   * What actually moved through the bank, as against what came off the party.
   *
   * `settled` is the amount the receivable was carried at and is what must come
   * off the customer's balance -- leave it alone or an ageing report shows a
   * residue nobody can clear. The cash leg is that plus the gain, or minus the
   * loss, which is exactly what makes the voucher balance. Derived here rather
   * than passed in so a caller cannot supply three figures that do not add up.
   */
  settledWithExchange: (d) =>
    toAmount(
      money(d.settled)
        .plus(money(d.exchangeGain))
        .minus(money(d.exchangeLoss)),
    ),
  /**
   * The same thing for money going OUT, and the sign is the other way round.
   *
   * THE ASYMMETRY IS REAL AND IS THE WHOLE REASON THIS IS A SECOND KEY.
   * A payable booked at 83,000 that costs 84,500 to settle is a LOSS of 1,500,
   * and 84,500 is what leaves the bank -- settled PLUS the loss. On a
   * receivable a loss means LESS came in. Reusing one key for both produced an
   * entry whose debits were 84,500 against credits of 81,500; the engine's
   * balance check refused it, which is the only reason it did not ship as a
   * plausible-looking voucher. Written down because the symmetry is intuitive
   * and wrong.
   */
  settledLessExchange: (d) =>
    toAmount(
      money(d.settled)
        .minus(money(d.exchangeGain))
        .plus(money(d.exchangeLoss)),
    ),
  exchangeGain: (d) => toAmount(d.exchangeGain),
  exchangeLoss: (d) => toAmount(d.exchangeLoss),
  cogs: (d) => toAmount(d.cogs),
};

/**
 * Most targets are a fixed slot. Three are chosen by the document instead, so
 * that one rule covers several shapes of the same transaction:
 *
 *   `'instrument'`     cash, bank or cheques-in-hand, so one rule covers
 *                      every receipt whatever it was settled with.
 *   `'settlement'`     cash, bank or payable, so one rule covers an expense
 *                      paid now and the same expense left owing.
 *   `'expenseLedger'`  the head the person picked, by ledger code rather than
 *                      through the map. See `PostingDocument.expenseLedgerCode`.
 */
export type RuleTarget = PostingSlot | 'instrument' | 'settlement' | 'expenseLedger';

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

  /**
   * An expense.
   *
   * Debit the head the person chose, debit the input tax they may claim, and
   * credit wherever the money came from -- or the supplier, if it has not been
   * paid yet.
   *
   * WHAT IS NOT HERE, AND WHY
   * There is no branch for "credit is blocked, so the tax is part of the
   * cost". That rule is real and it matters -- under s.17(5) the GST on a car,
   * on client entertainment or on a works contract is not claimable, and the
   * correct treatment is to add it to the expense rather than to park it in
   * Input CGST where it will inflate a 3B claim. But a `PostingRule` is
   * serialisable JSON by design (a Phase 0 `PostingRule` row is literally this
   * object), so it cannot hold an "if". The allocation therefore happens before
   * the rule, in `buildExpensePosting`, which is pure and tested. By the time a
   * document reaches here the question is already settled: either there is tax
   * to claim and it is in `tax`, or there never was and it is inside
   * `taxableValue`.
   *
   * VOUCHER TYPE
   * `JOURNAL` for all three settlements, not `PAYMENT` for the paid ones.
   * One document type, one voucher type, and the credited ledger already says
   * which it was -- Cash, Bank or Sundry Creditors -- so a Day Book still reads
   * correctly. Splitting it would mean two document types for one thing a
   * person does, and `voucherType` is fixed per rule. Worth revisiting if
   * users ask for expenses to appear under Payment in the Day Book.
   */
  EXPENSE: {
    voucherType: 'JOURNAL',
    requires: ['total'],
    instructions: [
      { target: 'expenseLedger', side: 'DEBIT', amount: 'taxableValue' },
      { target: 'inputCgst', side: 'DEBIT', amount: 'cgst' },
      { target: 'inputSgst', side: 'DEBIT', amount: 'sgst' },
      { target: 'inputIgst', side: 'DEBIT', amount: 'igst' },
      { target: 'inputCess', side: 'DEBIT', amount: 'cess' },
      { target: 'roundOff', side: 'DEBIT', amount: 'roundOff' },
      // withParty attaches the supplier only when the document carries one,
      // so a cash expense with no party posts a plain Cash credit and a
      // payable one ages against the supplier.
      { target: 'settlement', side: 'CREDIT', amount: 'total', withParty: true },
    ],
  },

  /**
   * Money in against a customer's balance.
   *
   * THE EXCHANGE LEGS, AND WHY THEY ARE IN THIS VOUCHER
   *
   * USD 1,000 invoiced at 83.00 is a receivable of 83,000. Paid when the rate
   * is 84.50 it brings 84,500 into the bank. Crediting the customer with
   * 84,500 would leave them 1,500 in credit forever; crediting Sales with the
   * difference would make revenue disagree with a GSTR-1 already filed. So:
   *
   *   Dr Bank            84,500   <- settledWithExchange
   *   Cr Sundry Debtors  83,000   <- settled, the rate it was booked at
   *   Cr Exchange Gain    1,500
   *
   * One voucher for one event. A separate journal for the difference would
   * balance too, and an auditor would then have to be told why a receipt and a
   * journal on the same day are the same transaction. Both exchange lines drop
   * out on `skipIfZero` for a rupee receipt, which is every receipt today, so
   * the entry is byte-for-byte what it has always been.
   */
  PAYMENT_RECEIVED: {
    voucherType: 'RECEIPT',
    requires: ['settled'],
    requiresInstrument: true,
    instructions: [
      { target: 'instrument', side: 'DEBIT', amount: 'settledWithExchange' },
      { target: 'debtors', side: 'CREDIT', amount: 'settled', withParty: true },
      { target: 'exchangeGain', side: 'CREDIT', amount: 'exchangeGain' },
      { target: 'exchangeLoss', side: 'DEBIT', amount: 'exchangeLoss' },
    ],
  },

  /** Money out against a supplier's balance. The mirror of the above. */
  PAYMENT_MADE: {
    voucherType: 'PAYMENT',
    requires: ['settled'],
    requiresInstrument: true,
    instructions: [
      { target: 'creditors', side: 'DEBIT', amount: 'settled', withParty: true },
      { target: 'instrument', side: 'CREDIT', amount: 'settledLessExchange' },
      { target: 'exchangeGain', side: 'CREDIT', amount: 'exchangeGain' },
      { target: 'exchangeLoss', side: 'DEBIT', amount: 'exchangeLoss' },
    ],
  },

  /**
   * A cheque received has cleared: the money leaves Cheques-in-Hand and
   * arrives in the bank.
   *
   * WHY CLEARING IS A VOUCHER AND NOT AN UPDATE
   * The money genuinely moved on the clearing date, from one asset to
   * another, and a business that received a cheque on the 28th and saw it
   * credited on the 2nd has two different facts in two different months. If
   * clearing edited the original receipt, the receipt would silently move
   * into the wrong period and the bank statement would never agree. So this
   * is its own dated entry, and the original receipt stands untouched.
   */
  CHEQUE_CLEARED: {
    voucherType: 'CONTRA',
    requires: ['settled'],
    instructions: [
      { target: 'bank', side: 'DEBIT', amount: 'settled' },
      { target: 'chequesInHand', side: 'CREDIT', amount: 'settled' },
    ],
  },

  /**
   * A cheque received has bounced: the money never arrived, and the party
   * owes it again.
   *
   * This reverses the receipt's effect without touching the receipt, by the
   * same rule the whole ledger runs on -- entries are never edited away. The
   * debtor goes back up, Cheques-in-Hand comes back down, and the history
   * shows what actually happened: a payment was received and then failed.
   * Any bank charge for the bounce is a separate expense, entered as one,
   * because it is the bank's fee and not part of the customer's debt.
   */
  CHEQUE_BOUNCED: {
    voucherType: 'JOURNAL',
    requires: ['settled'],
    instructions: [
      { target: 'debtors', side: 'DEBIT', amount: 'settled', withParty: true },
      { target: 'chequesInHand', side: 'CREDIT', amount: 'settled' },
    ],
  },

  // A credit note is a sales invoice run backwards, with the debit landing in
  // Sales Return rather than reducing Sales, so turnover stays auditable.
  /**
   * Period-end closing stock (roadmap R9).
   *
   * WHY THIS IS A VOUCHER AND NOT A LINE ON THE P&L
   *
   * The tempting fix for R9 is to have the P&L fetch the stock valuation and
   * show it as a row. It would read correctly and it would be a lie: the
   * Balance Sheet would still show no stock, the Trial Balance would not
   * contain the figure, and the two statements would disagree with each other
   * about the same business. Closing stock is an entry, and once it is an
   * entry every statement picks it up with no statement code changing at all
   * -- which is the same reason bank accounts were given their own ledgers.
   *
   * Dated the last day of the period. The counterpart is reversed on the
   * first day of the next one by OPENING_STOCK, because goods unsold on 31
   * March are a cost of the year they are finally sold in.
   */
  CLOSING_STOCK: {
    voucherType: 'JOURNAL',
    requires: ['total'],
    instructions: [
      { target: 'stock', side: 'DEBIT', amount: 'total' },
      { target: 'closingStock', side: 'CREDIT', amount: 'total' },
    ],
  },

  /** Last period's closing stock, charged to this period as it opens. */
  OPENING_STOCK: {
    voucherType: 'JOURNAL',
    requires: ['total'],
    instructions: [
      { target: 'openingStock', side: 'DEBIT', amount: 'total' },
      { target: 'stock', side: 'CREDIT', amount: 'total' },
    ],
  },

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

  // Closing and opening stock carry a valuation, not a supply. There is no
  // taxable value to agree with -- nothing is being sold to anyone, so there
  // is no GST and nothing to round -- and `total` is the whole document. The
  // invariant below would read that as a 1,32,440 discrepancy and refuse the
  // one entry R9 exists to make possible.
  const valuationOnly =
    doc.sourceType === 'CLOSING_STOCK' || doc.sourceType === 'OPENING_STOCK';
  if (valuationOnly) return;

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

/**
 * Resolves a rule target to the ledger code to post against.
 *
 * This returns a ledger code rather than a slot because `'expenseLedger'` has
 * no slot to return: the code comes off the document. Everything else still
 * goes through the tenant's posting map exactly as before, so a tenant that
 * has repointed `cash` or `creditors` keeps that.
 */
function resolveLedger(
  target: RuleTarget,
  doc: PostingDocument,
  map: PostingMap,
): string {
  if (target === 'expenseLedger') {
    const code = doc.expenseLedgerCode?.trim();
    if (!code) {
      throw new PostingConfigurationError(
        `${doc.sourceType} ${doc.sourceId} needs an expense ledger code`,
      );
    }
    // Deliberately not checked against the map or the chart here. This
    // function is pure and has no chart; the service resolves the code to a
    // real ledger row and fails there, with a message naming the head.
    return code;
  }

  if (target === 'settlement') {
    if (!doc.settlement) {
      throw new PostingConfigurationError(
        `${doc.sourceType} ${doc.sourceId} needs a settlement (cash, bank or credit)`,
      );
    }
    const slot: PostingSlot =
      doc.settlement === 'credit' ? 'creditors' : doc.settlement;
    return bankAware(map, doc, slot);
  }

  if (target === 'instrument') {
    if (!doc.instrument) {
      throw new PostingConfigurationError(
        `${doc.sourceType} ${doc.sourceId} needs an instrument (cash, bank or chequesInHand)`,
      );
    }
    return bankAware(map, doc, doc.instrument);
  }

  // A rule that names `bank` outright -- CHEQUE_CLEARED does -- gets the same
  // treatment as one that reaches it through `instrument`. Without this, the
  // document could choose its bank account everywhere except in the one rule
  // whose entire job is to name a bank account, and a cleared cheque would
  // land in the generic BANK ledger however carefully the account was picked.
  // `bankAware` is a no-op for every other slot, so nothing else changes.
  return bankAware(map, doc, target);
}

/**
 * The `bank` slot, redirected to a named account when the document names one.
 *
 * Guarded on the slot being `bank` rather than on the code being present: a
 * caller that passes the tenant's default account on every payment would
 * otherwise book a cash payment into a bank ledger, and the cash box -- the
 * figure a shopkeeper physically counts -- would stop matching.
 */
function bankAware(
  map: PostingMap,
  doc: PostingDocument,
  slot: PostingSlot,
): string {
  if (slot === 'bank') {
    const code = doc.bankLedgerCode?.trim();
    if (code) return code;
  }
  return requireLedger(map, slot);
}

function requireLedger(map: PostingMap, slot: PostingSlot): string {
  const ledger = map[slot];
  if (!ledger) {
    throw new PostingConfigurationError(
      `Posting map has no ledger for slot "${slot}"`,
    );
  }
  return ledger;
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
      `${doc.sourceType} ${doc.sourceId} needs an instrument (cash, bank or chequesInHand)`,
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

    const ledger = resolveLedger(instruction.target, doc, map);

    built.push(
      line(ledger, instruction.side, amount, {
        ...(instruction.withParty && doc.partyId
          ? { partyId: doc.partyId }
          : {}),
        ...(doc.costCentre ? { costCentre: doc.costCentre } : {}),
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
