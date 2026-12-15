import { allocateExpense } from '@billnova/billing-engine';
import type { Instrument, PostingDocument } from '@billnova/billing-engine';
import { toAmount, toNumber } from '@billnova/billing-engine';

/**
 * Turns a stored document into the `PostingDocument` the engine expects.
 *
 * These are the only functions that know how a particular table's columns map
 * onto the engine's vocabulary. They exist so no service re-derives it: the
 * engine must not see nine different line-item shapes (that is the reason
 * `PostingDocument` is deliberately not a Prisma `Invoice`), and nine services
 * must not each decide for themselves what a credit note's taxable value is.
 *
 * Pure. Takes rows, returns plain data, touches nothing.
 *
 * ── Which documents post, and which do not ───────────────────────────────
 *
 * Posting follows the accounting event, not the row's existence:
 *
 *   Invoice            posts unless DRAFT or VOID. A draft is not a sale yet
 *                      and a void never was.
 *   Purchase invoice   always posts: recording a supplier bill *is* the event,
 *                      and the table has no draft state.
 *   Credit/debit note  posts on ISSUE only. A draft note is a proposal; the
 *                      services already gate stock and the party balance on
 *                      the same transition, so the ledger follows the same one.
 *   Payment / receipt  always posts.
 *   Quotation, order,  post nothing, ever. They are commitments, not
 *   challan            transactions: no revenue, no liability, no tax point.
 *                      A challan moves stock, and stock is already a ledger of
 *                      its own (F3); valuing that movement into COGS waits for
 *                      the valuation method to be chosen (chart Q5).
 */

/** The GST heads a document carries, read off its own columns. */
function taxOf(doc: {
  cgstAmount?: any;
  sgstAmount?: any;
  igstAmount?: any;
  cessAmount?: any;
  items?: { cgstAmount?: any; sgstAmount?: any; igstAmount?: any; cessAmount?: any }[];
}) {
  // Document-level heads are not stored -- only the lines carry them -- so they
  // are summed from the items. Summing rather than halving `taxAmount` is the
  // point: the split was decided per line by the engine, and re-deriving it
  // here could disagree with what the GST return reports off the same rows.
  const items = doc.items ?? [];

  const add = (key: 'cgstAmount' | 'sgstAmount' | 'igstAmount' | 'cessAmount') =>
    items.reduce(
      (acc: any, i: any) => acc.plus(toAmount(i?.[key] ?? 0)),
      toAmount(0),
    );

  return {
    cgst: add('cgstAmount'),
    sgst: add('sgstAmount'),
    igst: add('igstAmount'),
    cess: add('cessAmount'),
  };
}

/** Whether an invoice's status represents a sale that happened. */
export function invoicePosts(status: string): boolean {
  return status !== 'DRAFT' && status !== 'VOID';
}

export function salesInvoiceDoc(
  invoice: any,
  /**
   * The cost centre every line of this entry carries -- in practice the
   * branch's, when the bill was raised at one.
   *
   * Taken as an argument rather than read off `invoice` because the invoice
   * row holds a `branchId`, not a code, and resolving it here would mean a
   * query inside a pure document builder. The caller has the branch already.
   */
  costCentre?: string | null,
): PostingDocument {
  return {
    sourceType: 'SALES_INVOICE',
    sourceId: invoice.id,
    number: invoice.invoiceNumber,
    date: invoice.date,
    partyId: invoice.customerId,
    taxableValue: invoice.subTotal,
    tax: taxOf(invoice),
    roundOff: invoice.roundOff ?? 0,
    total: invoice.totalAmount,
    narration: `Sales ${invoice.invoiceNumber}`,
    ...(costCentre ? { costCentre } : {}),
  };
}

/**
 * A supplier's bill.
 *
 * WHEN INPUT CREDIT IS BLOCKED, THE TAX IS COST
 * `itcEligible` decides which ledger the GST lands in, and the allocation is
 * the engine's `allocateExpense` rather than anything written here -- the rule
 * is the same one that applies to an expense, so it is the same function, and
 * `purchases` plays the part the expense head plays there. Blocked tax is not
 * a receivable: nobody will refund it, so it belongs in the cost of the goods.
 *
 * `itcEligible` is read with `!== false` rather than as a plain boolean. Every
 * bill written before the column existed has it true by migration default,
 * which matches what is already in their journal entries -- but a caller
 * passing a partially-selected row would otherwise get `undefined` and have
 * its credit silently blocked. Defaulting the *absence* of the field to
 * eligible keeps this function agreeing with the ledger it has already
 * written.
 */
export function purchaseInvoiceDoc(purchase: any): PostingDocument {
  const allocation = allocateExpense({
    taxableValue: purchase.subTotal,
    tax: taxOf(purchase),
    itcEligible: purchase.itcEligible !== false,
  });

  return {
    sourceType: 'PURCHASE_INVOICE',
    sourceId: purchase.id,
    number: purchase.purchaseNumber,
    date: purchase.date,
    partyId: purchase.vendorId,
    taxableValue: allocation.expenseAmount,
    tax: allocation.claimableTax,
    roundOff: purchase.roundOff ?? 0,
    total: purchase.totalAmount,
    narration: `Purchase ${purchase.billNumber || purchase.purchaseNumber}`,
  };
}

export function creditNoteDoc(note: any): PostingDocument {
  return {
    sourceType: 'CREDIT_NOTE',
    sourceId: note.id,
    number: note.creditNoteNumber,
    date: note.date,
    partyId: note.customerId,
    taxableValue: note.subTotal,
    tax: taxOf(note),
    roundOff: note.roundOff ?? 0,
    total: note.totalAmount,
    narration: `Credit note ${note.creditNoteNumber}`,
  };
}

export function debitNoteDoc(note: any): PostingDocument {
  return {
    sourceType: 'DEBIT_NOTE',
    sourceId: note.id,
    number: note.debitNoteNumber,
    date: note.date,
    partyId: note.vendorId,
    taxableValue: note.subTotal,
    tax: taxOf(note),
    roundOff: note.roundOff ?? 0,
    total: note.totalAmount,
    narration: `Debit note ${note.debitNoteNumber}`,
  };
}

/**
 * How a payment method maps onto the cash or bank ledger.
 *
 * CASH is cash; everything else moved through a bank, because a card, a UPI
 * transfer and a bank transfer all settle into the tenant's account. 'OTHER'
 * goes to bank too: a cheque and an adjustment both do, and treating an
 * unknown method as cash would overstate the cash box, which is the figure a
 * shopkeeper physically counts and would notice being wrong.
 */
/**
 * Which ledger the money lands in, from how it was paid.
 *
 * CASH is the cash box. A card, a UPI transfer and a bank transfer all settle
 * into the tenant's account, so they are all `bank`.
 *
 * A cheque depends on which way it is going, and this is the one asymmetry
 * worth knowing about:
 *
 *   Inward  -- Cheques-in-Hand. The customer has paid us; the bank has not
 *              yet agreed. Calling it bank on the day it arrives overstates
 *              the balance by every cheque that has not cleared, and makes
 *              the statement disagree for a reason nobody can find.
 *   Outward -- bank, on the day it is issued. That is the convention Indian
 *              businesses and their auditors expect, and it is exactly why a
 *              reconciliation has to tolerate unpresented cheques.
 */
export function instrumentFor(
  method: string | null | undefined,
  direction: 'INWARD' | 'OUTWARD' = 'INWARD',
): Instrument {
  if (method === 'CASH') return 'cash';
  if (method === 'CHEQUE' && direction === 'INWARD') return 'chequesInHand';
  return 'bank';
}

/**
 * The bank ledger a payment moved through, where one was named.
 *
 * Reads the account's *ledger code*, because that is what the engine resolves
 * against and what stays correct if the tenant renames the account. Absent
 * means the generic Bank ledger; the engine ignores it entirely for a cash
 * payment, so passing a default account on every payment is safe.
 */
function bankLedgerOf(payment: any): { bankLedgerCode?: string } {
  const code = payment?.bankAccount?.ledger?.code;
  return code ? { bankLedgerCode: code } : {};
}

export function receiptDoc(
  payment: any,
  number: string,
  /**
   * The realised exchange difference, as two non-negative amounts. Absent for
   * a rupee receipt, which drops both lines on `skipIfZero` and leaves the
   * entry exactly the two lines it has always been.
   */
  exchange?: { exchangeGain?: unknown; exchangeLoss?: unknown },
): PostingDocument {
  return {
    ...(exchange?.exchangeGain ? { exchangeGain: exchange.exchangeGain as never } : {}),
    ...(exchange?.exchangeLoss ? { exchangeLoss: exchange.exchangeLoss as never } : {}),
    sourceType: 'PAYMENT_RECEIVED',
    sourceId: payment.id,
    number,
    date: payment.date,
    partyId: payment.customerId,
    settled: payment.amount,
    instrument: instrumentFor(payment.method, 'INWARD'),
    ...bankLedgerOf(payment),
    narration: payment.referenceNo
      ? `Receipt ${number} (${payment.referenceNo})`
      : `Receipt ${number}`,
  };
}

export function paymentMadeDoc(
  payment: any,
  number: string,
  /** See `receiptDoc`. On a payable the sign convention is reversed. */
  exchange?: { exchangeGain?: unknown; exchangeLoss?: unknown },
): PostingDocument {
  return {
    ...(exchange?.exchangeGain ? { exchangeGain: exchange.exchangeGain as never } : {}),
    ...(exchange?.exchangeLoss ? { exchangeLoss: exchange.exchangeLoss as never } : {}),
    sourceType: 'PAYMENT_MADE',
    sourceId: payment.id,
    number,
    date: payment.date,
    partyId: payment.vendorId,
    settled: payment.amount,
    instrument: instrumentFor(payment.method, 'OUTWARD'),
    ...bankLedgerOf(payment),
    narration: payment.referenceNo
      ? `Payment ${number} (${payment.referenceNo})`
      : `Payment ${number}`,
  };
}

/**
 * The voucher number a payment posts under.
 *
 * A `Payment` row has no number of its own -- the table predates voucher
 * numbering -- so one is derived from its id. It has to be stable and unique
 * per tenant, because `vouchers` is unique on (tenant, type, number) and a
 * re-post must land on the same voucher rather than creating a second one.
 * The id is both, and the prefix keeps a Day Book readable.
 */
export function paymentVoucherNumber(
  prefix: 'RV' | 'PV',
  paymentId: string,
): string {
  return `${prefix}-${paymentId.slice(0, 8).toUpperCase()}`;
}

/** Sanity figure for a log line or a reconciliation report. */
export function docTotal(doc: PostingDocument): number {
  return toNumber(toAmount(doc.total ?? doc.settled ?? 0));
}
