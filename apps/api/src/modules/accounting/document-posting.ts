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

export function salesInvoiceDoc(invoice: any): PostingDocument {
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
  };
}

export function purchaseInvoiceDoc(purchase: any): PostingDocument {
  return {
    sourceType: 'PURCHASE_INVOICE',
    sourceId: purchase.id,
    number: purchase.purchaseNumber,
    date: purchase.date,
    partyId: purchase.vendorId,
    taxableValue: purchase.subTotal,
    tax: taxOf(purchase),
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
export function instrumentFor(method: string | null | undefined): Instrument {
  return method === 'CASH' ? 'cash' : 'bank';
}

export function receiptDoc(payment: any, number: string): PostingDocument {
  return {
    sourceType: 'PAYMENT_RECEIVED',
    sourceId: payment.id,
    number,
    date: payment.date,
    partyId: payment.customerId,
    settled: payment.amount,
    instrument: instrumentFor(payment.method),
    narration: payment.referenceNo
      ? `Receipt ${number} (${payment.referenceNo})`
      : `Receipt ${number}`,
  };
}

export function paymentMadeDoc(payment: any, number: string): PostingDocument {
  return {
    sourceType: 'PAYMENT_MADE',
    sourceId: payment.id,
    number,
    date: payment.date,
    partyId: payment.vendorId,
    settled: payment.amount,
    instrument: instrumentFor(payment.method),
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
