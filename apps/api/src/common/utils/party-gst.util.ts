import { BadRequestException } from '@nestjs/common';
import { checkGstin, findStateByCode, isSelectableStateCode } from '@billnova/billing-engine';

/**
 * Resolving a party's GSTIN and state code, once, for every path that writes
 * a customer or a vendor.
 *
 * WHY THIS IS SHARED AND NOT THREE LINES IN EACH SERVICE
 * Before this, four write paths disagreed:
 *   - customers.service wrote `gstin` and **never wrote stateCode at all**, so
 *     0 of 49 live customers had one and 182 of 252 documents resolved with
 *     `basis: 'UNKNOWN'`. That is the bug this file exists to close.
 *   - purchases.service.createVendor derived it as `gstin.slice(0, 2)`, with
 *     no validation, so "ABCDE1234F" silently stored a state code of "AB".
 *   - the inline vendor created from a purchase bill wrote `gstin` and skipped
 *     `stateCode`, reintroducing the customers bug on the vendor side.
 *   - business.service (the tenant's own profile) did it correctly, via the
 *     GSTIN verification call.
 *
 * A place of supply that is wrong is worse than one that is missing: missing,
 * a GSTR-1 generator refuses the row; wrong, it files it, and the customer's
 * GSTR-2B reconciliation surfaces it months later. So every derivation goes
 * through the state master, and anything that does not resolve is rejected at
 * the boundary rather than stored.
 */

export interface PartyGstInput {
  gstin?: string | null;
  stateCode?: string | null;
}

export interface PartyGstFields {
  gstin: string | null;
  stateCode: string | null;
}

/**
 * Normalises and validates a party's GST fields for a create.
 *
 * An explicit state code wins over the GSTIN's, because the place of supply is
 * where the goods go and that is not always the state the recipient is
 * registered in. When only a GSTIN is given the code comes from it, which is a
 * derivation rather than a guess: the code is the first two characters by
 * construction.
 *
 * Throws on input that cannot be resolved, naming the field, so the user can
 * fix it. Silently dropping it is what produced the empty columns.
 */
export function resolvePartyGst(input: PartyGstInput): PartyGstFields {
  const rawGstin = input.gstin?.trim() ?? '';
  const rawState = input.stateCode?.trim() ?? '';

  let gstin: string | null = null;
  let gstinState: string | null = null;

  if (rawGstin !== '') {
    const check = checkGstin(rawGstin);
    if (!check.valid) {
      throw new BadRequestException(gstinMessage(check.reason));
    }
    gstin = rawGstin.toUpperCase();
    gstinState = check.stateCode;
  }

  let stateCode: string | null = null;

  if (rawState !== '') {
    const state = findStateByCode(rawState);
    if (!state || !isSelectableStateCode(state.code)) {
      throw new BadRequestException(
        `State code "${rawState}" is not a GST state code. Pick a state from the list.`,
      );
    }
    stateCode = state.code;
  } else {
    stateCode = gstinState;
  }

  return { gstin, stateCode };
}

/**
 * The same, for an update, where "not supplied" and "cleared" differ.
 *
 * Returns only the keys the caller actually sent, so a PATCH that touches a
 * phone number does not blank a state code. The one coupling worth knowing:
 * sending a new GSTIN without a state code re-derives the state from it,
 * because the alternative is a party whose GSTIN says Maharashtra and whose
 * place of supply still says Delhi.
 */
export function resolvePartyGstPatch(
  input: PartyGstInput,
): Partial<PartyGstFields> {
  const patch: Partial<PartyGstFields> = {};

  const gstinSupplied = input.gstin !== undefined;
  const stateSupplied = input.stateCode !== undefined;

  if (!gstinSupplied && !stateSupplied) return patch;

  const resolved = resolvePartyGst({
    gstin: gstinSupplied ? input.gstin : null,
    stateCode: stateSupplied ? input.stateCode : null,
  });

  if (gstinSupplied) {
    patch.gstin = resolved.gstin;
  }

  if (stateSupplied) {
    patch.stateCode = resolved.stateCode;
  } else if (gstinSupplied && resolved.stateCode !== null) {
    // A new GSTIN re-derives the state it belongs to.
    patch.stateCode = resolved.stateCode;
  }

  return patch;
}

function gstinMessage(reason: string | undefined): string {
  switch (reason) {
    case 'LENGTH':
      return 'A GSTIN is 15 characters. Check it against the certificate.';
    case 'STATE_NOT_ALLOTTED':
      return 'That GSTIN does not start with a valid GST state code.';
    default:
      return 'That does not look like a GSTIN. The format is 22AAAAA0000A1Z5.';
  }
}
