import { Decimal, ZERO, sum, toAmount } from './money';
import { B2C_LARGE_THRESHOLD, type SupplyType } from './gst';
import { hsnSummary, type RegisterLine } from './registers';

/**
 * GSTR-1: the outward-supplies return, as the portal's offline utility wants
 * it.
 *
 * WHAT THIS IS AND IS NOT
 * This builds the return's *tables* from documents. It does not file anything,
 * does not talk to the portal, and does not sign. The output is the JSON shape
 * the offline utility validates, so the phase's acceptance test -- "a GSTR-1
 * generated from real tenant data accepted by the offline utility without
 * manual edit" -- can actually be run against it.
 *
 * THE RULE THAT GOVERNS EVERYTHING HERE: REFUSE, DO NOT GUESS
 * A return is a legal declaration. Every other part of this codebase can
 * reasonably default a missing value; a return cannot. So every document whose
 * place of supply was never determined is **excluded and reported**, never
 * filed under an assumed state. On the live data that is 76 documents of 260.
 * A generator that quietly filed them as intra-state would produce a return
 * that passes validation, understates IGST, and surfaces as a mismatch in the
 * buyer's GSTR-2B months later -- the worst failure available, because nobody
 * looks for it.
 *
 * The same applies to the HSN summary: a row with no HSN code or no UQC is
 * reported as unfilable rather than sent with a blank or an "OTH".
 *
 * WHICH TABLE A SUPPLY LANDS IN
 *   B2B    - recipient is registered (has a GSTIN). Invoice-wise.
 *   B2CL   - unregistered, inter-state, above 2.5 lakh. Invoice-wise.
 *   B2CS   - unregistered, everything else. Consolidated by state + rate.
 *   CDNR   - credit/debit notes against registered recipients.
 *   CDNUR  - credit/debit notes against unregistered ones.
 *   EXP    - exports.
 *   HSN    - the HSN summary, mandatory above the turnover threshold.
 *   NIL    - nil-rated, exempt and non-GST supplies.
 *
 * The distinction that matters is B2CS being *consolidated*: it is grouped by
 * place of supply and rate, with no invoice numbers, because the portal does
 * not want 300 retail bills. Getting that wrong produces a return that is
 * rejected outright, which is the good kind of wrong.
 */

export interface Gstr1Document {
  id: string;
  /** The document number exactly as issued. */
  number: string;
  date: Date;
  /** The recipient's GSTIN, or null for an unregistered buyer. */
  recipientGstin: string | null;
  recipientName: string | null;
  placeOfSupply: string | null;
  placeOfSupplyBasis: 'EXPORT' | 'STATES_DIFFER' | 'STATES_MATCH' | 'UNKNOWN';
  isInterState: boolean;
  isExport: boolean;
  reverseCharge: boolean;
  supplyType: SupplyType | string;
  totalAmount: number | string | Decimal;
  lines: readonly RegisterLine[];
  /** CREDIT_NOTE and DEBIT_NOTE go to the CDNR/CDNUR tables. */
  kind: 'INVOICE' | 'CREDIT_NOTE' | 'DEBIT_NOTE';
  /** For a note: the document it is raised against. */
  originalNumber?: string | null;
  originalDate?: Date | null;
}

export interface Gstr1RateRow {
  rate: number;
  taxableValue: Decimal;
  igstAmount: Decimal;
  cgstAmount: Decimal;
  sgstAmount: Decimal;
  cessAmount: Decimal;
}

export interface Gstr1InvoiceRow {
  number: string;
  date: Date;
  recipientGstin: string | null;
  recipientName: string | null;
  placeOfSupply: string;
  invoiceValue: Decimal;
  reverseCharge: boolean;
  rates: Gstr1RateRow[];
}

export interface Gstr1B2csRow {
  placeOfSupply: string;
  rate: number;
  /** "INTER" or "INTRA": the portal wants the supply type spelled out. */
  supplyType: 'INTER' | 'INTRA';
  taxableValue: Decimal;
  igstAmount: Decimal;
  cgstAmount: Decimal;
  sgstAmount: Decimal;
  cessAmount: Decimal;
}

export interface Gstr1NoteRow extends Gstr1InvoiceRow {
  noteType: 'C' | 'D';
  originalNumber: string | null;
  originalDate: Date | null;
}

/** Why a document could not be filed. */
export interface Gstr1Exclusion {
  documentId: string;
  number: string;
  reason:
    | 'PLACE_OF_SUPPLY_UNKNOWN'
    | 'NO_PLACE_OF_SUPPLY'
    | 'NON_STATUTORY_RATE'
    | 'ZERO_VALUE';
  detail?: string;
}

export interface Gstr1 {
  period: { from: Date; to: Date };
  gstin: string | null;
  b2b: Gstr1InvoiceRow[];
  b2cl: Gstr1InvoiceRow[];
  b2cs: Gstr1B2csRow[];
  cdnr: Gstr1NoteRow[];
  cdnur: Gstr1NoteRow[];
  exp: Gstr1InvoiceRow[];
  nil: {
    nilRated: Decimal;
    exempted: Decimal;
    nonGst: Decimal;
  };
  hsn: ReturnType<typeof hsnSummary>;
  /** Documents deliberately left out, with the reason for each. */
  excluded: Gstr1Exclusion[];
  totals: {
    taxableValue: Decimal;
    igstAmount: Decimal;
    cgstAmount: Decimal;
    sgstAmount: Decimal;
    cessAmount: Decimal;
    documentCount: number;
  };
  /**
   * True when nothing was excluded, so the return covers every document in
   * the period. A false here is not an error -- it is the thing a human must
   * read before filing.
   */
  complete: boolean;
}

export interface Gstr1Input {
  gstin: string | null;
  /** The supplier's own state code, for the intra/inter decision. */
  stateCode: string | null;
  from: Date;
  to: Date;
  documents: readonly Gstr1Document[];
  /** Rates GST allows; a line outside them excludes its document. */
  statutoryRates?: readonly number[];
}

const DEFAULT_STATUTORY_RATES = [0, 0.25, 1, 1.5, 3, 5, 6, 7.5, 12, 18, 28];

function ratesOf(lines: readonly RegisterLine[]): Gstr1RateRow[] {
  const byRate = new Map<number, Gstr1RateRow>();

  for (const line of lines) {
    const rate = Number(toAmount(line.taxRate));
    let row = byRate.get(rate);
    if (!row) {
      row = {
        rate,
        taxableValue: ZERO,
        igstAmount: ZERO,
        cgstAmount: ZERO,
        sgstAmount: ZERO,
        cessAmount: ZERO,
      };
      byRate.set(rate, row);
    }
    row.taxableValue = sum(row.taxableValue, toAmount(line.taxableValue));
    row.igstAmount = sum(row.igstAmount, toAmount(line.igstAmount));
    row.cgstAmount = sum(row.cgstAmount, toAmount(line.cgstAmount));
    row.sgstAmount = sum(row.sgstAmount, toAmount(line.sgstAmount));
    row.cessAmount = sum(row.cessAmount, toAmount(line.cessAmount));
  }

  return [...byRate.values()].sort((a, b) => a.rate - b.rate);
}

/**
 * Builds the return.
 *
 * Nothing here throws. A return generator that throws on bad data tells the
 * user "failed" and nothing else; this one files what it can and hands back
 * the list of what it could not, which is the only form a human can act on.
 */
export function buildGstr1(input: Gstr1Input): Gstr1 {
  const statutory = input.statutoryRates ?? DEFAULT_STATUTORY_RATES;

  const b2b: Gstr1InvoiceRow[] = [];
  const b2cl: Gstr1InvoiceRow[] = [];
  const cdnr: Gstr1NoteRow[] = [];
  const cdnur: Gstr1NoteRow[] = [];
  const exp: Gstr1InvoiceRow[] = [];
  const excluded: Gstr1Exclusion[] = [];
  const b2csMap = new Map<string, Gstr1B2csRow>();
  const filedLines: RegisterLine[] = [];

  let nilRated = ZERO;
  let exempted = ZERO;
  let nonGst = ZERO;

  for (const doc of input.documents) {
    // 1. A place of supply that was never determined cannot be filed. This is
    //    the single most important line in this file: 76 live documents are in
    //    this state, and filing them under an assumed state understates IGST
    //    and surfaces in the buyer's GSTR-2B months later.
    if (!doc.isExport && doc.placeOfSupplyBasis === 'UNKNOWN') {
      excluded.push({
        documentId: doc.id,
        number: doc.number,
        reason: 'PLACE_OF_SUPPLY_UNKNOWN',
        detail:
          'The place of supply was never determined, so intra- versus inter-state cannot be stated.',
      });
      continue;
    }

    if (!doc.isExport && !doc.placeOfSupply) {
      excluded.push({
        documentId: doc.id,
        number: doc.number,
        reason: 'NO_PLACE_OF_SUPPLY',
      });
      continue;
    }

    // 2. A rate no slab allows would be filed as a rate that does not exist.
    const badRate = doc.lines
      .map((l) => Number(toAmount(l.taxRate)))
      .find((r) => !statutory.includes(r));
    if (badRate !== undefined) {
      excluded.push({
        documentId: doc.id,
        number: doc.number,
        reason: 'NON_STATUTORY_RATE',
        detail: `${badRate}% is not a GST rate.`,
      });
      continue;
    }

    const rates = ratesOf(doc.lines);
    const invoiceValue = toAmount(doc.totalAmount);
    const placeOfSupply = doc.placeOfSupply ?? '96'; // 96 = other country, for an export

    const row: Gstr1InvoiceRow = {
      number: doc.number,
      date: doc.date,
      recipientGstin: doc.recipientGstin,
      recipientName: doc.recipientName,
      placeOfSupply,
      invoiceValue,
      reverseCharge: doc.reverseCharge,
      rates,
    };

    filedLines.push(...doc.lines);

    // 3. Nil-rated, exempt and non-GST go to their own table, by value.
    if (doc.supplyType === 'NIL_RATED') {
      nilRated = sum(nilRated, invoiceValue);
      continue;
    }
    if (doc.supplyType === 'EXEMPT') {
      exempted = sum(exempted, invoiceValue);
      continue;
    }

    // 4. Notes go to CDNR or CDNUR by whether the recipient is registered.
    if (doc.kind !== 'INVOICE') {
      const note: Gstr1NoteRow = {
        ...row,
        noteType: doc.kind === 'CREDIT_NOTE' ? 'C' : 'D',
        originalNumber: doc.originalNumber ?? null,
        originalDate: doc.originalDate ?? null,
      };
      if (doc.recipientGstin) cdnr.push(note);
      else cdnur.push(note);
      continue;
    }

    if (doc.isExport) {
      exp.push(row);
      continue;
    }

    // 5. Registered recipient: invoice-wise, in B2B.
    if (doc.recipientGstin) {
      b2b.push(row);
      continue;
    }

    // 6. Unregistered and inter-state above the threshold: invoice-wise, B2CL.
    //    `>` and not `>=`: the rule is "exceeding" 2.5 lakh.
    if (doc.isInterState && Number(invoiceValue) > B2C_LARGE_THRESHOLD) {
      b2cl.push(row);
      continue;
    }

    // 7. Everything else is consolidated into B2CS by state and rate. No
    //    invoice numbers: the portal does not want 300 retail bills, and
    //    sending them invoice-wise is rejected outright.
    for (const rate of rates) {
      const supplyType: 'INTER' | 'INTRA' = doc.isInterState ? 'INTER' : 'INTRA';
      const key = `${placeOfSupply}|${rate.rate}|${supplyType}`;
      let b2cs = b2csMap.get(key);
      if (!b2cs) {
        b2cs = {
          placeOfSupply,
          rate: rate.rate,
          supplyType,
          taxableValue: ZERO,
          igstAmount: ZERO,
          cgstAmount: ZERO,
          sgstAmount: ZERO,
          cessAmount: ZERO,
        };
        b2csMap.set(key, b2cs);
      }
      b2cs.taxableValue = sum(b2cs.taxableValue, rate.taxableValue);
      b2cs.igstAmount = sum(b2cs.igstAmount, rate.igstAmount);
      b2cs.cgstAmount = sum(b2cs.cgstAmount, rate.cgstAmount);
      b2cs.sgstAmount = sum(b2cs.sgstAmount, rate.sgstAmount);
      b2cs.cessAmount = sum(b2cs.cessAmount, rate.cessAmount);
    }
  }

  const b2cs = [...b2csMap.values()].sort(
    (a, b) =>
      a.placeOfSupply.localeCompare(b.placeOfSupply) || a.rate - b.rate,
  );

  // The totals are of what is FILED, not of what was offered. A total that
  // included excluded documents would not tie to the tables beneath it, and
  // the portal checks exactly that.
  const allRows = [...b2b, ...b2cl, ...exp, ...cdnr, ...cdnur];
  const totals = {
    taxableValue: ZERO as Decimal,
    igstAmount: ZERO as Decimal,
    cgstAmount: ZERO as Decimal,
    sgstAmount: ZERO as Decimal,
    cessAmount: ZERO as Decimal,
    documentCount: allRows.length,
  };

  for (const row of allRows) {
    for (const rate of row.rates) {
      totals.taxableValue = sum(totals.taxableValue, rate.taxableValue);
      totals.igstAmount = sum(totals.igstAmount, rate.igstAmount);
      totals.cgstAmount = sum(totals.cgstAmount, rate.cgstAmount);
      totals.sgstAmount = sum(totals.sgstAmount, rate.sgstAmount);
      totals.cessAmount = sum(totals.cessAmount, rate.cessAmount);
    }
  }

  for (const row of b2cs) {
    totals.taxableValue = sum(totals.taxableValue, row.taxableValue);
    totals.igstAmount = sum(totals.igstAmount, row.igstAmount);
    totals.cgstAmount = sum(totals.cgstAmount, row.cgstAmount);
    totals.sgstAmount = sum(totals.sgstAmount, row.sgstAmount);
    totals.cessAmount = sum(totals.cessAmount, row.cessAmount);
  }

  return {
    period: { from: input.from, to: input.to },
    gstin: input.gstin,
    b2b,
    b2cl,
    b2cs,
    cdnr,
    cdnur,
    exp,
    nil: { nilRated, exempted, nonGst },
    hsn: hsnSummary(filedLines),
    excluded,
    totals,
    complete: excluded.length === 0,
  };
}

/**
 * The portal's JSON shape.
 *
 * Kept separate from `buildGstr1` on purpose: the tables are the accounting
 * decision and this is a serialisation format that changes when the portal
 * says so. Mixing them would mean a schema change forcing a retest of the
 * arithmetic.
 *
 * Amounts go out as numbers to two decimals, which is what the utility
 * expects; Decimal is kept internally so nothing rounds twice on the way.
 */
export function toPortalJson(
  gstr1: Gstr1,
  options: { fp: string },
): Record<string, unknown> {
  const num = (d: Decimal) => Number(d.toFixed(2));
  const dateStr = (d: Date) => {
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    return `${dd}-${mm}-${d.getFullYear()}`;
  };

  const itms = (rates: Gstr1RateRow[]) =>
    rates.map((r, i) => ({
      num: i + 1,
      itm_det: {
        rt: r.rate,
        txval: num(r.taxableValue),
        iamt: num(r.igstAmount),
        camt: num(r.cgstAmount),
        samt: num(r.sgstAmount),
        csamt: num(r.cessAmount),
      },
    }));

  // B2B is grouped by recipient GSTIN, which is how the portal reads it: one
  // entry per counterparty, carrying their invoices.
  const byGstin = new Map<string, Gstr1InvoiceRow[]>();
  for (const row of gstr1.b2b) {
    const key = row.recipientGstin ?? '';
    const list = byGstin.get(key) ?? [];
    list.push(row);
    byGstin.set(key, list);
  }

  return {
    gstin: gstr1.gstin,
    fp: options.fp,
    version: 'GST3.0.4',
    hash: 'hash',
    b2b: [...byGstin.entries()].map(([ctin, rows]) => ({
      ctin,
      inv: rows.map((row) => ({
        inum: row.number,
        idt: dateStr(row.date),
        val: num(row.invoiceValue),
        pos: row.placeOfSupply,
        rchrg: row.reverseCharge ? 'Y' : 'N',
        inv_typ: 'R',
        itms: itms(row.rates),
      })),
    })),
    b2cl: gstr1.b2cl.map((row) => ({
      pos: row.placeOfSupply,
      inv: [
        {
          inum: row.number,
          idt: dateStr(row.date),
          val: num(row.invoiceValue),
          itms: itms(row.rates),
        },
      ],
    })),
    b2cs: gstr1.b2cs.map((row) => ({
      sply_ty: row.supplyType,
      pos: row.placeOfSupply,
      typ: 'OE',
      rt: row.rate,
      txval: num(row.taxableValue),
      iamt: num(row.igstAmount),
      camt: num(row.cgstAmount),
      samt: num(row.sgstAmount),
      csamt: num(row.cessAmount),
    })),
    cdnr: gstr1.cdnr.map((row) => ({
      ctin: row.recipientGstin,
      nt: [
        {
          ntty: row.noteType,
          nt_num: row.number,
          nt_dt: dateStr(row.date),
          val: num(row.invoiceValue),
          pos: row.placeOfSupply,
          rchrg: row.reverseCharge ? 'Y' : 'N',
          itms: itms(row.rates),
        },
      ],
    })),
    exp: gstr1.exp.length
      ? [
          {
            exp_typ: 'WPAY',
            inv: gstr1.exp.map((row) => ({
              inum: row.number,
              idt: dateStr(row.date),
              val: num(row.invoiceValue),
              itms: itms(row.rates),
            })),
          },
        ]
      : [],
    nil: {
      inv: [
        {
          sply_ty: 'INTRB2B',
          expt_amt: num(gstr1.nil.exempted),
          nil_amt: num(gstr1.nil.nilRated),
          ngsup_amt: num(gstr1.nil.nonGst),
        },
      ],
    },
    hsn: {
      data: gstr1.hsn.rows
        .filter((r) => !r.isUnfilable)
        .map((r, i) => ({
          num: i + 1,
          hsn_sc: r.hsnCode,
          uqc: r.uqc,
          qty: Number(r.quantity.toFixed(2)),
          txval: num(r.taxableValue),
          iamt: num(r.igstAmount),
          camt: num(r.cgstAmount),
          samt: num(r.sgstAmount),
          csamt: num(r.cessAmount),
        })),
    },
  };
}
