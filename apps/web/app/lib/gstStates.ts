/**
 * The GST state codes, for the pickers that capture a place of supply.
 *
 * WHY THIS LIST IS DUPLICATED FROM THE ENGINE
 * `packages/billing-engine/src/states.ts` is the authority and validates every
 * write; this is a display copy. The web app does not depend on the engine
 * workspace and should not start to for a list of 38 constants: the web build
 * is prebuilt and shipped as a standalone folder, and a workspace dependency
 * is exactly the thing that has broken deploys on this host before.
 *
 * The duplication is safe in one direction only, and that is the direction
 * that matters: if this list is missing a state, a user cannot pick it; if
 * this list had a state the engine rejects, the API refuses the write with a
 * message. The server is the gate, so a stale copy here degrades to "cannot
 * select" rather than to bad data.
 *
 * 25 (Daman & Diu) is absent deliberately — retired in the 2020 merger into
 * 26. 99 (Centre Jurisdiction) is absent because no tenant supplies to it;
 * the engine excludes it from the selectable set for the same reason.
 */

export interface GstStateOption {
  code: string;
  name: string;
}

export const GST_STATE_OPTIONS: readonly GstStateOption[] = [
  { code: '01', name: 'Jammu & Kashmir' },
  { code: '02', name: 'Himachal Pradesh' },
  { code: '03', name: 'Punjab' },
  { code: '04', name: 'Chandigarh' },
  { code: '05', name: 'Uttarakhand' },
  { code: '06', name: 'Haryana' },
  { code: '07', name: 'Delhi' },
  { code: '08', name: 'Rajasthan' },
  { code: '09', name: 'Uttar Pradesh' },
  { code: '10', name: 'Bihar' },
  { code: '11', name: 'Sikkim' },
  { code: '12', name: 'Arunachal Pradesh' },
  { code: '13', name: 'Nagaland' },
  { code: '14', name: 'Manipur' },
  { code: '15', name: 'Mizoram' },
  { code: '16', name: 'Tripura' },
  { code: '17', name: 'Meghalaya' },
  { code: '18', name: 'Assam' },
  { code: '19', name: 'West Bengal' },
  { code: '20', name: 'Jharkhand' },
  { code: '21', name: 'Odisha' },
  { code: '22', name: 'Chhattisgarh' },
  { code: '23', name: 'Madhya Pradesh' },
  { code: '24', name: 'Gujarat' },
  { code: '26', name: 'Dadra & Nagar Haveli and Daman & Diu' },
  { code: '27', name: 'Maharashtra' },
  { code: '29', name: 'Karnataka' },
  { code: '30', name: 'Goa' },
  { code: '31', name: 'Lakshadweep' },
  { code: '32', name: 'Kerala' },
  { code: '33', name: 'Tamil Nadu' },
  { code: '34', name: 'Puducherry' },
  { code: '35', name: 'Andaman & Nicobar Islands' },
  { code: '36', name: 'Telangana' },
  { code: '37', name: 'Andhra Pradesh' },
  { code: '38', name: 'Ladakh' },
  { code: '96', name: 'Other Country' },
  { code: '97', name: 'Other Territory' },
];

/**
 * The state code embedded in a GSTIN, or null.
 *
 * Mirrors the engine's `stateCodeFromGstin`: the first two characters, and
 * only when the rest is long enough to be a GSTIN at all. Used to pre-fill the
 * picker as the user types a GSTIN, which is the whole reason most parties will
 * ever get a state code — nobody fills in a second field by choice.
 */
export function stateCodeFromGstinInput(gstin: string): string | null {
  const trimmed = gstin.trim().toUpperCase();
  if (trimmed.length !== 15) return null;

  const code = trimmed.slice(0, 2);
  if (!/^\d{2}$/.test(code) || code === '00') return null;

  return GST_STATE_OPTIONS.some((s) => s.code === code) ? code : null;
}

/** "Maharashtra (27)", or an empty string for an unset code. */
export function describeStateCode(code: string | null | undefined): string {
  if (!code) return '';
  const match = GST_STATE_OPTIONS.find((s) => s.code === code);
  return match ? `${match.name} (${match.code})` : '';
}
