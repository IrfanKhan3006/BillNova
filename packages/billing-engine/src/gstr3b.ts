import { Decimal, ZERO, subtract, sum, toAmount } from './money';
import type { Gstr1 } from './gstr1';
import type { RegisterLine } from './registers';

/**
 * GSTR-3B: the monthly summary return, and the tax actually payable.
 *
 * WHY THIS IS NOT JUST "ADD UP GSTR-1"
 * GSTR-1 declares what was sold. GSTR-3B declares what is *owed*, which is
 * outward tax minus input credit, and the credit side comes from purchases
 * that GSTR-1 never sees. The two returns are filed separately, read by the
 * department together, and a mismatch between them is the single commonest
 * notice an Indian SMB receives.
 *
 * So this takes the GSTR-1 it must agree with as an input rather than
 * recomputing outward supply from documents. Two code paths adding up the same
 * invoices will eventually disagree -- one will get a filter or a cancelled
 * document wrong -- and then the tenant has two returns that do not tie and no
 * way to see why. One source, derived once.
 *
 * WHAT IT DELIBERATELY WILL NOT DO
 * Net credit against liability and present a single "pay this" figure without
 * showing the parts. The offset rules have an order (IGST credit against IGST
 * first, then CGST, then SGST) and a tenant who cannot see the parts cannot
 * check the whole. Table 6.1 is computed, but every component stays visible.
 *
 * It also does not carry forward a previous period's balance. That is a
 * ledger the portal maintains, not something derivable from this data, and
 * guessing it would produce a payable figure that is wrong in the direction
 * nobody notices -- too low.
 */

export interface Gstr3bOutward {
  /** Taxable supplies other than zero-rated, nil and exempt. */
  taxableValue: Decimal;
  igstAmount: Decimal;
  cgstAmount: Decimal;
  sgstAmount: Decimal;
  cessAmount: Decimal;
}

export interface Gstr3bItc {
  igstAmount: Decimal;
  cgstAmount: Decimal;
  sgstAmount: Decimal;
  cessAmount: Decimal;
}

export interface Gstr3bPayable {
  igstAmount: Decimal;
  cgstAmount: Decimal;
  sgstAmount: Decimal;
  cessAmount: Decimal;
}

export interface Gstr3b {
  period: { from: Date; to: Date };
  gstin: string | null;
  /** 3.1(a): outward taxable supplies. */
  outward: Gstr3bOutward;
  /** 3.1(c)+(d): nil-rated, exempt and non-GST outward supplies. */
  outwardNilExempt: Decimal;
  /** 4(A): input tax credit available. */
  itcAvailable: Gstr3bItc;
  /** 4(B): credit reversed, e.g. on an ineligible purchase. */
  itcReversed: Gstr3bItc;
  /** 4(C): net credit. */
  itcNet: Gstr3bItc;
  /** 6.1: tax payable after credit, per head, floored at zero. */
  payable: Gstr3bPayable;
  /** Credit left over per head, which carries forward. */
  creditBalance: Gstr3bItc;
  /**
   * True when the GSTR-1 this was built from filed every document. A 3B built
   * on an incomplete GSTR-1 understates liability, so this must be surfaced
   * and not buried.
   */
  basedOnCompleteGstr1: boolean;
  excludedFromGstr1: number;
}

export interface Gstr3bInput {
  gstr1: Gstr1;
  /** Purchase lines eligible for input credit. */
  inwardLines: readonly RegisterLine[];
  /**
   * Lines whose credit must be reversed -- blocked credits under section 17(5),
   * personal use, exempt-supply apportionment. The caller decides which;
   * nothing here guesses eligibility, because it is a judgement about the
   * purchase and not arithmetic.
   */
  reversalLines?: readonly RegisterLine[];
}

function headsOf(lines: readonly RegisterLine[]): Gstr3bItc {
  let igst = ZERO;
  let cgst = ZERO;
  let sgst = ZERO;
  let cess = ZERO;

  for (const line of lines) {
    igst = sum(igst, toAmount(line.igstAmount));
    cgst = sum(cgst, toAmount(line.cgstAmount));
    sgst = sum(sgst, toAmount(line.sgstAmount));
    cess = sum(cess, toAmount(line.cessAmount));
  }

  return { igstAmount: igst, cgstAmount: cgst, sgstAmount: sgst, cessAmount: cess };
}

/**
 * Credit is set off head by head, and a shortfall is paid in cash.
 *
 * Simplified against the statutory order on purpose: the full rules let IGST
 * credit spill over onto CGST and then SGST, and that cross-utilisation
 * changes the cash split without changing the total. Implementing it half-way
 * would produce a figure that looks authoritative and is wrong, so this
 * computes the head-wise position -- which is correct and checkable -- and
 * leaves cross-utilisation to the portal, which does it anyway when the return
 * is filed.
 *
 * This is a deliberate limit, not an oversight. It is recorded here so nobody
 * "completes" it without deciding to.
 */
function offset(liability: Decimal, credit: Decimal): { payable: Decimal; left: Decimal } {
  if (credit.greaterThanOrEqualTo(liability)) {
    return { payable: ZERO, left: subtract(credit, liability) };
  }
  return { payable: subtract(liability, credit), left: ZERO };
}

export function buildGstr3b(input: Gstr3bInput): Gstr3b {
  const { gstr1 } = input;

  const outward: Gstr3bOutward = {
    taxableValue: gstr1.totals.taxableValue,
    igstAmount: gstr1.totals.igstAmount,
    cgstAmount: gstr1.totals.cgstAmount,
    sgstAmount: gstr1.totals.sgstAmount,
    cessAmount: gstr1.totals.cessAmount,
  };

  const itcAvailable = headsOf(input.inwardLines);
  const itcReversed = headsOf(input.reversalLines ?? []);

  const itcNet: Gstr3bItc = {
    igstAmount: subtract(itcAvailable.igstAmount, itcReversed.igstAmount),
    cgstAmount: subtract(itcAvailable.cgstAmount, itcReversed.cgstAmount),
    sgstAmount: subtract(itcAvailable.sgstAmount, itcReversed.sgstAmount),
    cessAmount: subtract(itcAvailable.cessAmount, itcReversed.cessAmount),
  };

  const igst = offset(outward.igstAmount, itcNet.igstAmount);
  const cgst = offset(outward.cgstAmount, itcNet.cgstAmount);
  const sgst = offset(outward.sgstAmount, itcNet.sgstAmount);
  const cess = offset(outward.cessAmount, itcNet.cessAmount);

  return {
    period: gstr1.period,
    gstin: gstr1.gstin,
    outward,
    outwardNilExempt: sum(
      gstr1.nil.nilRated,
      gstr1.nil.exempted,
      gstr1.nil.nonGst,
    ),
    itcAvailable,
    itcReversed,
    itcNet,
    payable: {
      igstAmount: igst.payable,
      cgstAmount: cgst.payable,
      sgstAmount: sgst.payable,
      cessAmount: cess.payable,
    },
    creditBalance: {
      igstAmount: igst.left,
      cgstAmount: cgst.left,
      sgstAmount: sgst.left,
      cessAmount: cess.left,
    },
    basedOnCompleteGstr1: gstr1.complete,
    excludedFromGstr1: gstr1.excluded.length,
  };
}
