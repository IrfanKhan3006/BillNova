import { Decimal, ZERO, subtract, sum, toAmount } from './money';
import { normaliseStateCode } from './gst';

/**
 * GSTR-2B reconciliation: what the supplier declared against what we recorded.
 *
 * WHY THIS IS THE MOST VALUABLE REPORT IN THE PHASE
 * Input credit may only be claimed on an invoice the *supplier* declared. So
 * the binding constraint on a tenant's cash is not their own bookkeeping but
 * whether their suppliers filed. A bill sitting in our books with no matching
 * 2B row is credit that cannot be claimed this month, and the tenant usually
 * finds out when the department asks rather than when it happens.
 *
 * THE FOUR OUTCOMES, AND WHY "NEARLY MATCHED" IS ITS OWN CATEGORY
 *   MATCHED      - same invoice, same tax, within tolerance.
 *   MISMATCHED   - found, but the tax differs. Credit is limited to the
 *                  declared figure, so the difference is money.
 *   MISSING_IN_2B- we have the bill, the supplier has not declared it. Chase
 *                  the supplier; do not claim yet.
 *   MISSING_IN_BOOKS - the supplier declared a supply we never recorded.
 *                  Either an unrecorded purchase or an invoice issued against
 *                  our GSTIN by mistake, and the second is worth knowing fast.
 *
 * Collapsing MISMATCHED into MISSING would be the easy simplification and the
 * wrong one: a mismatch is a conversation about an amount, a missing row is a
 * conversation about existence, and they go to different people.
 *
 * MATCHING IS DELIBERATELY FORGIVING ON FORMAT AND STRICT ON MONEY
 * Invoice numbers are typed by humans at both ends: "INV/001", "inv-001" and
 * "INV 001" are one invoice, so the key is normalised. The tax figures are not
 * normalised at all beyond a one-rupee tolerance for rounding, because a
 * difference in tax is the entire point of the exercise.
 */

export interface Gstr2bRow {
  /** The supplier's GSTIN, as the portal gives it. */
  supplierGstin: string;
  supplierName?: string | null;
  invoiceNumber: string;
  invoiceDate?: Date | null;
  invoiceValue?: number | string | Decimal | null;
  taxableValue: number | string | Decimal;
  igstAmount: number | string | Decimal;
  cgstAmount: number | string | Decimal;
  sgstAmount: number | string | Decimal;
  cessAmount?: number | string | Decimal | null;
  placeOfSupply?: string | null;
  /** The portal's own eligibility flag, where it gives one. */
  itcEligible?: boolean | null;
}

export interface BookBill {
  id: string;
  supplierGstin: string | null;
  supplierName?: string | null;
  invoiceNumber: string;
  invoiceDate?: Date | null;
  taxableValue: number | string | Decimal;
  igstAmount: number | string | Decimal;
  cgstAmount: number | string | Decimal;
  sgstAmount: number | string | Decimal;
  cessAmount?: number | string | Decimal | null;
}

export type MatchStatus =
  | 'MATCHED'
  | 'MISMATCHED'
  | 'MISSING_IN_2B'
  | 'MISSING_IN_BOOKS';

export interface ReconciliationRow {
  status: MatchStatus;
  supplierGstin: string | null;
  supplierName: string | null;
  invoiceNumber: string;
  bookBillId: string | null;
  /** Tax per head: ours, theirs, and the difference. */
  book: TaxHeadSet | null;
  portal: TaxHeadSet | null;
  difference: TaxHeadSet | null;
  /** The total tax difference, for sorting by what matters. */
  totalDifference: Decimal;
  notes: string[];
}

export interface TaxHeadSet {
  taxableValue: Decimal;
  igstAmount: Decimal;
  cgstAmount: Decimal;
  sgstAmount: Decimal;
  cessAmount: Decimal;
  totalTax: Decimal;
}

export interface Reconciliation {
  rows: ReconciliationRow[];
  summary: {
    matched: number;
    mismatched: number;
    missingIn2b: number;
    missingInBooks: number;
    /** Credit we have booked that the portal does not support. */
    creditAtRisk: Decimal;
    /** Credit the portal allows that we have not booked. */
    creditUnclaimed: Decimal;
  };
}

/** The absolute value of a Decimal, for comparing a signed difference. */
function absAmount(value: Decimal): Decimal {
  return value.isNegative() ? value.negated() : value;
}

/**
 * One rupee. Both sides round independently -- the supplier's software rounds
 * its own way -- so an exact-equality match would report a mismatch on nearly
 * every invoice and the report would be ignored.
 */
export const MATCH_TOLERANCE = 1;

/**
 * Normalises an invoice number for matching only.
 *
 * Case, spaces, slashes, hyphens and leading zeroes all vary between what a
 * supplier types into their software and what we type into ours. The stored
 * value is never changed; this is a comparison key.
 */
export function matchKey(gstin: string | null, invoiceNumber: string): string {
  const g = (gstin ?? '').trim().toUpperCase();
  const n = invoiceNumber
    .trim()
    .toUpperCase()
    .replace(/[\s/\\\-_.]/g, '')
    .replace(/^0+/, '');
  return `${g}|${n}`;
}

function heads(src: {
  taxableValue: number | string | Decimal;
  igstAmount: number | string | Decimal;
  cgstAmount: number | string | Decimal;
  sgstAmount: number | string | Decimal;
  cessAmount?: number | string | Decimal | null;
}): TaxHeadSet {
  const igst = toAmount(src.igstAmount);
  const cgst = toAmount(src.cgstAmount);
  const sgst = toAmount(src.sgstAmount);
  const cess = toAmount(src.cessAmount ?? 0);
  return {
    taxableValue: toAmount(src.taxableValue),
    igstAmount: igst,
    cgstAmount: cgst,
    sgstAmount: sgst,
    cessAmount: cess,
    totalTax: sum(igst, cgst, sgst, cess),
  };
}

function diff(book: TaxHeadSet, portal: TaxHeadSet): TaxHeadSet {
  return {
    taxableValue: subtract(book.taxableValue, portal.taxableValue),
    igstAmount: subtract(book.igstAmount, portal.igstAmount),
    cgstAmount: subtract(book.cgstAmount, portal.cgstAmount),
    sgstAmount: subtract(book.sgstAmount, portal.sgstAmount),
    cessAmount: subtract(book.cessAmount, portal.cessAmount),
    totalTax: subtract(book.totalTax, portal.totalTax),
  };
}

export function reconcileGstr2b(
  bills: readonly BookBill[],
  portalRows: readonly Gstr2bRow[],
  tolerance: number = MATCH_TOLERANCE,
): Reconciliation {
  const portalByKey = new Map<string, Gstr2bRow>();
  for (const row of portalRows) {
    portalByKey.set(matchKey(row.supplierGstin, row.invoiceNumber), row);
  }

  const rows: ReconciliationRow[] = [];
  const consumed = new Set<string>();

  let matched = 0;
  let mismatched = 0;
  let missingIn2b = 0;
  let creditAtRisk = ZERO;

  for (const bill of bills) {
    const key = matchKey(bill.supplierGstin, bill.invoiceNumber);
    const portalRow = portalByKey.get(key);
    const bookHeads = heads(bill);

    if (!portalRow) {
      missingIn2b += 1;
      // Everything we booked is unsupported until the supplier files.
      creditAtRisk = sum(creditAtRisk, bookHeads.totalTax);
      rows.push({
        status: 'MISSING_IN_2B',
        supplierGstin: bill.supplierGstin,
        supplierName: bill.supplierName ?? null,
        invoiceNumber: bill.invoiceNumber,
        bookBillId: bill.id,
        book: bookHeads,
        portal: null,
        difference: null,
        totalDifference: bookHeads.totalTax,
        notes: [
          bill.supplierGstin
            ? 'The supplier has not declared this invoice. Credit cannot be claimed until they file it.'
            : 'This bill has no supplier GSTIN, so it can never be matched to a 2B row. Credit on it is not claimable.',
        ],
      });
      continue;
    }

    consumed.add(key);
    const portalHeads = heads(portalRow);
    const d = diff(bookHeads, portalHeads);
    const notes: string[] = [];

    if (portalRow.itcEligible === false) {
      notes.push(
        'The portal marks this invoice as ineligible for credit. Do not claim it without checking why.',
      );
    }

    // The place of supply disagreeing is worth saying even when the money
    // matches: it decides IGST against CGST+SGST, so the heads will diverge
    // at the next invoice from the same supplier.
    const ourState = normaliseStateCode(portalRow.placeOfSupply ?? null);
    if (portalRow.placeOfSupply && !ourState) {
      notes.push(`The 2B row carries an unrecognised place of supply, "${portalRow.placeOfSupply}".`);
    }

    if (Number(absAmount(d.totalTax)) <= tolerance) {
      matched += 1;
      rows.push({
        status: 'MATCHED',
        supplierGstin: bill.supplierGstin,
        supplierName: bill.supplierName ?? portalRow.supplierName ?? null,
        invoiceNumber: bill.invoiceNumber,
        bookBillId: bill.id,
        book: bookHeads,
        portal: portalHeads,
        difference: d,
        totalDifference: d.totalTax,
        notes,
      });
      continue;
    }

    mismatched += 1;
    // Credit is limited to what the supplier declared, so only an excess on
    // our side is at risk. A shortfall is unclaimed credit, counted below.
    if (Number(d.totalTax) > 0) {
      creditAtRisk = sum(creditAtRisk, d.totalTax);
    }
    notes.push(
      Number(d.totalTax) > 0
        ? 'We have booked more tax than the supplier declared. Credit is limited to their figure.'
        : 'The supplier declared more tax than we booked. Check the bill was entered in full.',
    );
    rows.push({
      status: 'MISMATCHED',
      supplierGstin: bill.supplierGstin,
      supplierName: bill.supplierName ?? portalRow.supplierName ?? null,
      invoiceNumber: bill.invoiceNumber,
      bookBillId: bill.id,
      book: bookHeads,
      portal: portalHeads,
      difference: d,
      totalDifference: d.totalTax,
      notes,
    });
  }

  // Anything the portal has that we never consumed is a supply we did not
  // record. The second reading of this is the alarming one: somebody issued
  // an invoice against our GSTIN that we know nothing about.
  let missingInBooks = 0;
  let creditUnclaimed = ZERO;

  for (const [key, row] of portalByKey) {
    if (consumed.has(key)) continue;
    missingInBooks += 1;
    const portalHeads = heads(row);
    creditUnclaimed = sum(creditUnclaimed, portalHeads.totalTax);
    rows.push({
      status: 'MISSING_IN_BOOKS',
      supplierGstin: row.supplierGstin,
      supplierName: row.supplierName ?? null,
      invoiceNumber: row.invoiceNumber,
      bookBillId: null,
      book: null,
      portal: portalHeads,
      difference: null,
      totalDifference: portalHeads.totalTax,
      notes: [
        'The supplier declared this supply and we have no bill for it. Either it was never recorded, or it was issued against this GSTIN in error.',
      ],
    });
  }

  // Sorted by what the row is worth, biggest first: a reconciliation nobody
  // reads to the end should put the money at the top.
  rows.sort(
    (a, b) => Number(absAmount(b.totalDifference)) - Number(absAmount(a.totalDifference)),
  );

  return {
    rows,
    summary: {
      matched,
      mismatched,
      missingIn2b,
      missingInBooks,
      creditAtRisk,
      creditUnclaimed,
    },
  };
}
