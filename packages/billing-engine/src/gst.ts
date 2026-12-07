import { Decimal, subtract, toAmount, toRate } from './money';

/**
 * The GST split: which tax heads a supply attracts, and how much of each.
 *
 * WHY THIS IS A MODULE AND NOT A FEW LINES IN THE INVOICE SERVICE
 * `cgstAmount`, `sgstAmount`, `igstAmount` and `isInterState` are columns the
 * F2 migration added and that nothing populated -- a GST return read off this
 * data would have reported every supply as zero-rated. The decisions here are
 * statutory and have one correct answer each, so they belong somewhere pure
 * and exhaustively tested rather than inline in a 900-line service.
 *
 * THE RULES, AND WHERE THEY COME FROM
 *   - Intra-state supply: CGST + SGST, each at half the slab rate.
 *   - Inter-state supply: IGST at the full slab rate.
 *   - Export / zero-rated: no tax heads, and it is always treated as
 *     inter-state (there is no state to be "within").
 *   - Place of supply decides it, not the customer's billing address. For
 *     goods that is normally where they are delivered; this module takes the
 *     state code it is given and does not try to infer it.
 *
 * THE ROUNDING RULE THAT MATTERS
 * Half of an odd number of paise is not representable: 18.01 / 2 = 9.005.
 * Rounding both halves independently gives 9.01 + 9.01 = 18.02, which is a
 * paisa the document does not have and a Trial Balance that does not tie. So
 * CGST is rounded and SGST is the *remainder*: cgst + sgst == tax, exactly,
 * always. The asymmetry is deliberate and is the convention the GST portal's
 * own utilities use.
 *
 * See docs/ACCOUNTING_ROADMAP.md section 3 (F2).
 */

/** The supply types GSTR-1 distinguishes. */
export const SUPPLY_TYPES = [
  'B2B',
  'B2C_SMALL',
  'B2C_LARGE',
  'EXPORT',
  'NIL_RATED',
  'EXEMPT',
] as const;

export type SupplyType = (typeof SUPPLY_TYPES)[number];

/**
 * The threshold above which an unregistered inter-state supply is reported
 * invoice-by-invoice (B2C_LARGE) instead of in the consolidated B2CS table.
 *
 * 2.5 lakh at the time of writing. A statutory number, so it is named rather
 * than inlined -- when it changes, it changes here.
 */
export const B2C_LARGE_THRESHOLD = 250000;

/**
 * The state code embedded in a GSTIN: the first two characters.
 *
 * Returns null for anything that is not a plausible GSTIN, rather than a
 * wrong state code. A GSTIN is 15 characters, the first two being the state
 * code as digits.
 */
export function stateCodeFromGstin(
  gstin: string | null | undefined,
): string | null {
  if (!gstin) return null;

  const trimmed = gstin.trim().toUpperCase();
  if (trimmed.length !== 15) return null;

  const code = trimmed.slice(0, 2);
  if (!/^\d{2}$/.test(code)) return null;

  // "00" is not an allotted state code.
  return code === '00' ? null : code;
}

/** Normalises a state code to the two-digit form used for comparison. */
export function normaliseStateCode(
  code: string | null | undefined,
): string | null {
  if (code === null || code === undefined) return null;

  const trimmed = String(code).trim();
  if (!/^\d{1,2}$/.test(trimmed)) return null;

  const padded = trimmed.padStart(2, '0');
  return padded === '00' ? null : padded;
}

export interface SupplyPlace {
  /** The supplier's state code, or its GSTIN to take the code from. */
  supplierStateCode?: string | null;
  supplierGstin?: string | null;
  /** The place of supply's state code, or the recipient's GSTIN. */
  placeOfSupply?: string | null;
  recipientStateCode?: string | null;
  recipientGstin?: string | null;
  isExport?: boolean;
}

export interface ResolvedPlace {
  supplierStateCode: string | null;
  placeOfSupply: string | null;
  isInterState: boolean;
  /**
   * Why the answer is what it is. Worth returning: "inter-state" and "we do
   * not know where this went" produce the same `isInterState` today and must
   * not be confused when a return is filed off this data.
   */
  basis: 'EXPORT' | 'STATES_DIFFER' | 'STATES_MATCH' | 'UNKNOWN';
}

/**
 * Decides intra- versus inter-state, once, so no other layer re-decides it.
 *
 * An unknown place of supply defaults to **intra-state**, which is the
 * conservative choice for a product whose tenants are almost all local
 * retailers: it keeps the existing CGST+SGST behaviour rather than silently
 * reclassifying historic local sales as inter-state. `basis: 'UNKNOWN'`
 * records that it was a default and not a determination, so a GSTR-1
 * generator can refuse to file those rows instead of filing them wrongly.
 */
export function resolveSupplyPlace(input: SupplyPlace): ResolvedPlace {
  const supplierStateCode =
    normaliseStateCode(input.supplierStateCode) ??
    stateCodeFromGstin(input.supplierGstin);

  const placeOfSupply =
    normaliseStateCode(input.placeOfSupply) ??
    normaliseStateCode(input.recipientStateCode) ??
    stateCodeFromGstin(input.recipientGstin);

  if (input.isExport) {
    return {
      supplierStateCode,
      placeOfSupply,
      isInterState: true,
      basis: 'EXPORT',
    };
  }

  if (!supplierStateCode || !placeOfSupply) {
    return {
      supplierStateCode,
      placeOfSupply,
      isInterState: false,
      basis: 'UNKNOWN',
    };
  }

  return {
    supplierStateCode,
    placeOfSupply,
    isInterState: supplierStateCode !== placeOfSupply,
    basis:
      supplierStateCode === placeOfSupply ? 'STATES_MATCH' : 'STATES_DIFFER',
  };
}

export interface SupplyTypeInput {
  recipientGstin?: string | null;
  isExport?: boolean;
  isInterState: boolean;
  /** The document's invoice value, for the B2C_LARGE threshold. */
  totalAmount?: Decimal | number | string | null;
  /** True when every line is nil-rated or exempt. */
  isNilRated?: boolean;
  isExempt?: boolean;
}

/**
 * The GSTR-1 table a supply belongs in.
 *
 * Order matters: export beats everything, a registered recipient makes it
 * B2B whatever the value, and only then does the B2C threshold apply.
 */
export function deriveSupplyType(input: SupplyTypeInput): SupplyType {
  if (input.isExport) return 'EXPORT';
  if (input.isNilRated) return 'NIL_RATED';
  if (input.isExempt) return 'EXEMPT';

  if (stateCodeFromGstin(input.recipientGstin)) return 'B2B';

  // B2C_LARGE is an inter-state concept only: a local sale to an
  // unregistered buyer goes in B2CS whatever it is worth.
  if (input.isInterState) {
    const total = toAmount(input.totalAmount ?? 0);
    if (total.greaterThan(B2C_LARGE_THRESHOLD)) return 'B2C_LARGE';
  }

  return 'B2C_SMALL';
}

export interface TaxHeads {
  cgstRate: Decimal;
  cgstAmount: Decimal;
  sgstRate: Decimal;
  sgstAmount: Decimal;
  igstRate: Decimal;
  igstAmount: Decimal;
  cessRate: Decimal;
  cessAmount: Decimal;
}

export interface SplitTaxInput {
  /** The total tax on the line, already computed and rounded to paise. */
  taxAmount: Decimal | number | string | null | undefined;
  /** The slab rate as a percentage, e.g. 18 for 18%. */
  taxRate?: Decimal | number | string | null;
  isInterState: boolean;
  cessAmount?: Decimal | number | string | null;
  cessRate?: Decimal | number | string | null;
}

/**
 * Splits a line's tax into the heads that must be reported.
 *
 * Takes the already-computed `taxAmount` rather than recomputing it from the
 * rate, so the heads can never disagree with the figure on the document. The
 * invariant this guarantees, and that `gst.spec.ts` asserts over a range of
 * awkward values:
 *
 *   cgstAmount + sgstAmount + igstAmount === taxAmount
 */
export function splitTax(input: SplitTaxInput): TaxHeads {
  const taxAmount = toAmount(input.taxAmount ?? 0);
  const rate = toRate(input.taxRate ?? 0);
  const zero = toAmount(0);
  const zeroRate = toRate(0);

  const cessAmount = toAmount(input.cessAmount ?? 0);
  const cessRate = toRate(input.cessRate ?? 0);

  if (input.isInterState) {
    return {
      cgstRate: zeroRate,
      cgstAmount: zero,
      sgstRate: zeroRate,
      sgstAmount: zero,
      igstRate: rate,
      igstAmount: taxAmount,
      cessRate,
      cessAmount,
    };
  }

  // Half the rate each. The rate column is Decimal(9,4), so 18% -> 9.0000 and
  // an odd slab like 5% -> 2.5000, both exact.
  const halfRate = toRate(rate.dividedBy(2));

  // The amount, however, must sum back exactly: CGST is rounded to paise and
  // SGST takes the remainder. See the note at the top of this file.
  const cgstAmount = toAmount(taxAmount.dividedBy(2));
  const sgstAmount = subtract(taxAmount, cgstAmount);

  return {
    cgstRate: halfRate,
    cgstAmount,
    sgstRate: halfRate,
    sgstAmount,
    igstRate: zeroRate,
    igstAmount: zero,
    cessRate,
    cessAmount,
  };
}

/**
 * The same split for a whole document, by summing the lines' heads.
 *
 * Summing the already-split lines rather than splitting the document total:
 * splitting the total independently can differ from the sum of the lines by a
 * paisa, and the lines are what a GSTR-1 HSN summary is built from.
 */
export function sumTaxHeads(heads: readonly TaxHeads[]): TaxHeads {
  const zero = toAmount(0);
  const zeroRate = toRate(0);

  return heads.reduce<TaxHeads>(
    (acc, h) => ({
      // Rates are per-line and do not sum; the document-level rate is only
      // meaningful when every line shares a slab, so it is left at the last
      // line's rate for a single-slab document and ignored otherwise.
      cgstRate: h.cgstRate,
      sgstRate: h.sgstRate,
      igstRate: h.igstRate,
      cessRate: h.cessRate,
      cgstAmount: acc.cgstAmount.plus(h.cgstAmount),
      sgstAmount: acc.sgstAmount.plus(h.sgstAmount),
      igstAmount: acc.igstAmount.plus(h.igstAmount),
      cessAmount: acc.cessAmount.plus(h.cessAmount),
    }),
    {
      cgstRate: zeroRate,
      sgstRate: zeroRate,
      igstRate: zeroRate,
      cessRate: zeroRate,
      cgstAmount: zero,
      sgstAmount: zero,
      igstAmount: zero,
      cessAmount: zero,
    },
  );
}
