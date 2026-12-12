import { BadRequestException } from '@nestjs/common';
import { checkHsn, hsnMessage, toUqc, isUqc } from '@billnova/billing-engine';

/**
 * Normalising a product's GST-reporting fields: its HSN or SAC code, and the
 * unit its quantity is reported in.
 *
 * WHY THE VALIDATION IS LENIENT ON ABSENCE AND STRICT ON CONTENT
 * All 46 live products had no HSN code when this was written. Making the field
 * mandatory would therefore break every product edit in the system on the day
 * it shipped, for tenants who have no idea what an HSN code is and whose CA
 * has not been asked yet. So an empty code stays allowed, and a code that is
 * *present* must be well-formed -- the failure this prevents is the quiet one,
 * where "6109abc" or "61" sits in the column until a return is generated
 * eight months later and rejected with no clue why.
 *
 * The digit obligation is checked but **not enforced**. A tenant over 5 crore
 * must report 6 digits, and refusing their 4-digit code at the product form
 * would block them from saving a product they can still legally sell today.
 * The right place to raise it is the return, where it is actionable and where
 * the turnover figure is known. This helper returns the warning so a caller
 * can surface it.
 */

export interface ProductGstInput {
  hsnCode?: string | null;
  unit?: string | null;
  isService?: boolean;
}

export interface ProductGstFields {
  hsnCode: string | null;
  unit: string | null;
  /** Non-fatal: shown to the user, never thrown. */
  warning?: string;
}

/** For a create, where absent means "not given" and empty means "none". */
export function resolveProductGst(input: ProductGstInput): ProductGstFields {
  const rawHsn = input.hsnCode?.trim() ?? '';
  const rawUnit = input.unit?.trim() ?? '';

  let hsnCode: string | null = null;
  let warning: string | undefined;

  if (rawHsn !== '') {
    const check = checkHsn(rawHsn);
    if (!check.valid) {
      throw new BadRequestException(hsnMessage(check));
    }
    hsnCode = check.code;

    // A service with a goods code, or the reverse, is the mistake nobody
    // catches by eye. Warned rather than refused: `isService` is a flag the
    // user may not have set correctly either, and this helper does not know
    // which of the two is wrong.
    if (input.isService === true && !check.isService) {
      warning =
        'This is marked as a service but the code is an HSN, not a SAC. A SAC has six digits and begins 99.';
    } else if (input.isService === false && check.isService) {
      warning =
        'The code is a SAC, which is for services, but this product is marked as goods.';
    }
  }

  let unit: string | null = null;
  if (rawUnit !== '') {
    // The unit stays as the user wrote it -- it is their vocabulary and it
    // prints on the invoice.
    //
    // An unmappable unit WARNS and does not refuse, and that is a correction
    // of an earlier version of this file that threw. The product form has
    // always offered SQIN, RFT and RMTR, and no statutory UQC exists for
    // square inches or for feet-based length -- so throwing would have made
    // several units the UI itself offers unsaveable, which is a regression
    // dressed up as validation. Mapping them to the nearest code would be
    // worse: RFT is feet and MTR is metres, so it would misstate quantity on
    // a return.
    //
    // The refusal still happens, in the right place: the line's UQC comes out
    // null, the HSN summary flags the row as unfilable, and GSTR-1 reports it
    // rather than filing a quantity in the wrong unit.
    unit = rawUnit;
    if (!toUqc(rawUnit) && !warning) {
      warning = `"${rawUnit}" has no GST unit code, so products in this unit cannot appear in the HSN summary of a return. PCS, KGS, LTR, MTR, BOX and SQFT all have one.`;
    }
  }

  return { hsnCode, unit, warning };
}

/**
 * For a patch: only the keys the caller actually sent.
 *
 * `unit` is `string` and not `string | null` on purpose -- the column is
 * non-nullable with a default of PCS, so there is no such thing as clearing
 * it, and letting the type say otherwise pushed the error into Prisma's
 * generated types instead of into this file.
 */
export interface ProductGstPatch {
  hsnCode?: string | null;
  unit?: string;
  warning?: string;
}

export function resolveProductGstPatch(
  input: ProductGstInput,
): ProductGstPatch {
  const patch: ProductGstPatch = {};

  if (input.hsnCode !== undefined) {
    const resolved = resolveProductGst({
      hsnCode: input.hsnCode,
      isService: input.isService,
    });
    patch.hsnCode = resolved.hsnCode;
    if (resolved.warning) patch.warning = resolved.warning;
  }

  if (input.unit !== undefined) {
    const raw = input.unit?.trim() ?? '';
    if (raw === '') {
      // Clearing the unit is not allowed: every line needs one, and the
      // schema defaults it to PCS rather than null.
      throw new BadRequestException('A product needs a unit.');
    }
    // Unmappable units warn rather than refuse; see resolveProductGst.
    patch.unit = raw;
    if (!toUqc(raw) && !patch.warning) {
      patch.warning = `"${raw}" has no GST unit code, so products in this unit cannot appear in the HSN summary of a return.`;
    }
  }

  return patch;
}

/** Re-exported so callers need not reach into the engine for one check. */
export { isUqc };
