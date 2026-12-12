import { Decimal, ZERO, sum, toAmount } from './money';

/**
 * Rate-slab and HSN registers: the readable intermediate between documents and
 * a GST return.
 *
 * WHY BUILD THESE BEFORE GSTR-1
 * A GSTR-1 JSON is unreadable by the person responsible for it. When the
 * portal rejects it, or worse accepts something wrong, there is no way to see
 * which sales caused it. These registers are the same arithmetic in a form a
 * tenant and their CA can check by hand against their own books -- a slab, a
 * taxable value, the heads, and a count of documents. Every figure in the
 * eventual return comes from here, so a return that disagrees with the
 * register is a bug in the return rather than a mystery.
 *
 * They are also what makes the UNKNOWN problem visible. 182 of 252 documents
 * had no determinable place of supply, which in a return means rows silently
 * refused. In a register it means a line labelled "place of supply not known"
 * with a value against it, which someone will act on.
 *
 * PURE, AND DELIBERATELY SO
 * These take rows and return totals. No Prisma, no dates parsed from strings,
 * no tenant lookups. The service layer selects the rows for a period; the
 * arithmetic is here where it can be tested exhaustively, which is the same
 * reason splitTax lives in gst.ts.
 */

/** One document line, as a register reads it. */
export interface RegisterLine {
  /** The slab, as a percentage: 5 for 5%. */
  taxRate: number | string | Decimal;
  taxableValue: number | string | Decimal;
  cgstAmount: number | string | Decimal;
  sgstAmount: number | string | Decimal;
  igstAmount: number | string | Decimal;
  cessAmount: number | string | Decimal;
  /** The HSN or SAC, if the line carries one. */
  hsnCode?: string | null;
  /** The statutory UQC, if the line carries one. */
  uqc?: string | null;
  quantity?: number | string | Decimal | null;
  /** Which document this line belongs to, for the document count. */
  documentId: string;
  /**
   * How the place of supply was decided. A register must distinguish
   * "inter-state" from "we do not know", because the second cannot be filed.
   */
  basis?: 'EXPORT' | 'STATES_DIFFER' | 'STATES_MATCH' | 'UNKNOWN' | null;
}

export interface RateSlabRow {
  /** The slab as written, e.g. 5 or 18. */
  taxRate: number;
  taxableValue: Decimal;
  cgstAmount: Decimal;
  sgstAmount: Decimal;
  igstAmount: Decimal;
  cessAmount: Decimal;
  totalTax: Decimal;
  /** Distinct documents contributing to this slab. */
  documentCount: number;
  lineCount: number;
  /**
   * True when the slab is not one GST allows. Reported rather than dropped:
   * two live invoice lines carry 10% and 2%, and a register that hides them
   * is how they reach a return.
   */
  isNonStatutory: boolean;
}

export interface RateSlabRegister {
  rows: RateSlabRow[];
  taxableValue: Decimal;
  totalTax: Decimal;
  documentCount: number;
  /**
   * Lines whose place of supply was never determined. These are the rows a
   * return must refuse, so the register names their value rather than
   * burying them in the totals.
   */
  undeterminedTaxableValue: Decimal;
  undeterminedLineCount: number;
  /** Slabs present in the data that GST does not allow. */
  nonStatutoryRates: number[];
}

/**
 * The slabs GST actually allows.
 *
 * 0.25 and 3 are the bullion and precious-stone rates, which look like typos
 * and are not. The compensation cess rates are separate and are not slabs.
 */
export const STATUTORY_RATES: readonly number[] = Object.freeze([
  0, 0.25, 1, 1.5, 3, 5, 6, 7.5, 12, 18, 28,
]);

export function isStatutoryRate(rate: number): boolean {
  return STATUTORY_RATES.includes(rate);
}

/**
 * Groups lines by slab.
 *
 * The document count is of *distinct* documents, which is why a Set is kept
 * per slab: an invoice with a 5% line and an 18% line is one document in each
 * row and one document in the total, not two.
 */
export function rateSlabRegister(
  lines: readonly RegisterLine[],
): RateSlabRegister {
  const bySlab = new Map<
    number,
    {
      taxableValue: Decimal;
      cgst: Decimal;
      sgst: Decimal;
      igst: Decimal;
      cess: Decimal;
      documents: Set<string>;
      lineCount: number;
    }
  >();

  const allDocuments = new Set<string>();
  let undeterminedTaxableValue = ZERO;
  let undeterminedLineCount = 0;

  for (const line of lines) {
    const rate = Number(toAmount(line.taxRate));
    const taxable = toAmount(line.taxableValue);

    let slab = bySlab.get(rate);
    if (!slab) {
      slab = {
        taxableValue: ZERO,
        cgst: ZERO,
        sgst: ZERO,
        igst: ZERO,
        cess: ZERO,
        documents: new Set<string>(),
        lineCount: 0,
      };
      bySlab.set(rate, slab);
    }

    slab.taxableValue = sum(slab.taxableValue, taxable);
    slab.cgst = sum(slab.cgst, toAmount(line.cgstAmount));
    slab.sgst = sum(slab.sgst, toAmount(line.sgstAmount));
    slab.igst = sum(slab.igst, toAmount(line.igstAmount));
    slab.cess = sum(slab.cess, toAmount(line.cessAmount));
    slab.documents.add(line.documentId);
    slab.lineCount += 1;

    allDocuments.add(line.documentId);

    if (line.basis === 'UNKNOWN') {
      undeterminedTaxableValue = sum(undeterminedTaxableValue, taxable);
      undeterminedLineCount += 1;
    }
  }

  const rows: RateSlabRow[] = [...bySlab.entries()]
    .map(([taxRate, slab]) => {
      const totalTax = sum(sum(slab.cgst, slab.sgst), sum(slab.igst, slab.cess));
      return {
        taxRate,
        taxableValue: slab.taxableValue,
        cgstAmount: slab.cgst,
        sgstAmount: slab.sgst,
        igstAmount: slab.igst,
        cessAmount: slab.cess,
        totalTax,
        documentCount: slab.documents.size,
        lineCount: slab.lineCount,
        isNonStatutory: !isStatutoryRate(taxRate),
      };
    })
    .sort((a, b) => a.taxRate - b.taxRate);

  const taxableValue = rows.reduce((acc, r) => sum(acc, r.taxableValue), ZERO);
  const totalTax = rows.reduce((acc, r) => sum(acc, r.totalTax), ZERO);

  return {
    rows,
    taxableValue,
    totalTax,
    documentCount: allDocuments.size,
    undeterminedTaxableValue,
    undeterminedLineCount,
    nonStatutoryRates: rows.filter((r) => r.isNonStatutory).map((r) => r.taxRate),
  };
}

export interface HsnSummaryRow {
  hsnCode: string | null;
  uqc: string | null;
  quantity: Decimal;
  taxableValue: Decimal;
  cgstAmount: Decimal;
  sgstAmount: Decimal;
  igstAmount: Decimal;
  cessAmount: Decimal;
  totalTax: Decimal;
  lineCount: number;
  /**
   * True when this row cannot be filed as it stands: a GSTR-1 HSN summary
   * needs both an HSN and a UQC on every row.
   */
  isUnfilable: boolean;
  missing: ('HSN' | 'UQC')[];
}

export interface HsnSummary {
  rows: HsnSummaryRow[];
  taxableValue: Decimal;
  totalTax: Decimal;
  /** Rows that would have to be refused by a return generator. */
  unfilableRows: number;
  unfilableTaxableValue: Decimal;
}

/**
 * The HSN summary a GSTR-1 reports, grouped by HSN and UQC together.
 *
 * Both are the grouping key because the portal reports quantity per unit: the
 * same HSN sold in kilograms and in pieces is two rows, and summing them would
 * report a quantity in no unit at all.
 *
 * A row missing either field is kept, flagged and counted rather than dropped.
 * Dropping it makes the summary's taxable value quietly disagree with the
 * rate-slab register, and reconciling two reports that should tie is how a
 * whole evening disappears.
 */
export function hsnSummary(lines: readonly RegisterLine[]): HsnSummary {
  const byKey = new Map<
    string,
    {
      hsnCode: string | null;
      uqc: string | null;
      quantity: Decimal;
      taxableValue: Decimal;
      cgst: Decimal;
      sgst: Decimal;
      igst: Decimal;
      cess: Decimal;
      lineCount: number;
    }
  >();

  for (const line of lines) {
    const hsn = line.hsnCode?.trim() || null;
    const uqc = line.uqc?.trim() || null;
    const key = `${hsn ?? ''}|${uqc ?? ''}`;

    let row = byKey.get(key);
    if (!row) {
      row = {
        hsnCode: hsn,
        uqc,
        quantity: ZERO,
        taxableValue: ZERO,
        cgst: ZERO,
        sgst: ZERO,
        igst: ZERO,
        cess: ZERO,
        lineCount: 0,
      };
      byKey.set(key, row);
    }

    row.quantity = sum(row.quantity, toAmount(line.quantity ?? 0));
    row.taxableValue = sum(row.taxableValue, toAmount(line.taxableValue));
    row.cgst = sum(row.cgst, toAmount(line.cgstAmount));
    row.sgst = sum(row.sgst, toAmount(line.sgstAmount));
    row.igst = sum(row.igst, toAmount(line.igstAmount));
    row.cess = sum(row.cess, toAmount(line.cessAmount));
    row.lineCount += 1;
  }

  const rows: HsnSummaryRow[] = [...byKey.values()]
    .map((row) => {
      const missing: ('HSN' | 'UQC')[] = [];
      if (!row.hsnCode) missing.push('HSN');
      if (!row.uqc) missing.push('UQC');

      return {
        hsnCode: row.hsnCode,
        uqc: row.uqc,
        quantity: row.quantity,
        taxableValue: row.taxableValue,
        cgstAmount: row.cgst,
        sgstAmount: row.sgst,
        igstAmount: row.igst,
        cessAmount: row.cess,
        totalTax: sum(sum(row.cgst, row.sgst), sum(row.igst, row.cess)),
        lineCount: row.lineCount,
        isUnfilable: missing.length > 0,
        missing,
      };
    })
    .sort((a, b) => {
      // Unfilable rows first: they are the ones needing action.
      if (a.isUnfilable !== b.isUnfilable) return a.isUnfilable ? -1 : 1;
      return (a.hsnCode ?? '').localeCompare(b.hsnCode ?? '');
    });

  return {
    rows,
    taxableValue: rows.reduce((acc, r) => sum(acc, r.taxableValue), ZERO),
    totalTax: rows.reduce((acc, r) => sum(acc, r.totalTax), ZERO),
    unfilableRows: rows.filter((r) => r.isUnfilable).length,
    unfilableTaxableValue: rows
      .filter((r) => r.isUnfilable)
      .reduce((acc, r) => sum(acc, r.taxableValue), ZERO),
  };
}
