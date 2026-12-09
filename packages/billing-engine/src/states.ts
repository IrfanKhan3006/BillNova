/**
 * The GST state master: every allotted state/UT code, and the rules for
 * reading one off a GSTIN.
 *
 * WHY THIS IS A MASTER AND NOT A FREE-TEXT FIELD
 * `Customer.stateCode` and `Vendor.stateCode` have existed since the F2
 * migration and **nothing ever wrote to them** -- measured on 9 Dec 2026,
 * 0 of 49 customers had one. That is not a cosmetic gap: the place of supply
 * is what decides CGST+SGST against IGST, so with no state code
 * `resolveSupplyPlace` returns `basis: 'UNKNOWN'` and a GSTR-1 generator must
 * refuse the row rather than file it wrongly. 182 of 252 backfilled documents
 * are in exactly that position.
 *
 * So the field has to be captured, and a captured field needs a master: a
 * two-character free-text box collects "MH", "27 ", "Maharashtra" and "7"
 * from four different users, and a return that groups by place of supply then
 * reports four states instead of one. The codes are statutory, there are 38
 * of them, and they change about once a decade -- a seeded list is both
 * cheaper and more correct than validation by regex.
 *
 * WHAT IS DELIBERATELY NOT HERE
 * No "guess the state from the address" helper. A wrong place of supply is a
 * misfiled return and an ITC mismatch for the customer months later, which is
 * materially worse than an empty field that a GSTR-1 generator can refuse.
 * The only derivation allowed is from a GSTIN, where the code is embedded in
 * the first two characters by construction and cannot be a guess.
 *
 * See docs/ACCOUNTING_ROADMAP.md section 5, Phase 2 workstream 1.
 */

export interface GstState {
  /** The two-digit statutory code, as stored. */
  code: string;
  /** The state or union territory's name, for display. */
  name: string;
  /** The ISO-style alpha abbreviation users actually type. */
  abbr: string;
  /**
   * True for a union territory without its own legislature, where the second
   * head of an intra-state supply is UTGST rather than SGST. The arithmetic is
   * identical -- half the slab each -- so the split does not branch on it, but
   * a return's labels do, and GSTR-1 distinguishes them.
   */
  isUnionTerritory?: boolean;
}

/**
 * The allotted codes, in statutory order.
 *
 * Three entries that are easy to get wrong and are therefore spelled out:
 *   - 26 is Dadra & Nagar Haveli and Daman & Diu, merged in 2020. The old 25
 *     (Daman & Diu) is no longer allotted and is kept out of this list, so a
 *     document carrying it fails validation rather than filing to a UT that
 *     no longer exists.
 *   - 97 is "Other Territory" and 96 is "Other Country"; both are real codes
 *     a return can carry, and 96 is how an export's place of supply is
 *     expressed.
 *   - 99 ("Centre Jurisdiction") is allotted but is not a place of supply a
 *     tenant of this product will ever issue to, so it is listed and excluded
 *     from the pickable set by `isSelectableStateCode`.
 */
export const GST_STATES: readonly GstState[] = Object.freeze([
  { code: '01', name: 'Jammu & Kashmir', abbr: 'JK' },
  { code: '02', name: 'Himachal Pradesh', abbr: 'HP' },
  { code: '03', name: 'Punjab', abbr: 'PB' },
  { code: '04', name: 'Chandigarh', abbr: 'CH', isUnionTerritory: true },
  { code: '05', name: 'Uttarakhand', abbr: 'UK' },
  { code: '06', name: 'Haryana', abbr: 'HR' },
  { code: '07', name: 'Delhi', abbr: 'DL' },
  { code: '08', name: 'Rajasthan', abbr: 'RJ' },
  { code: '09', name: 'Uttar Pradesh', abbr: 'UP' },
  { code: '10', name: 'Bihar', abbr: 'BR' },
  { code: '11', name: 'Sikkim', abbr: 'SK' },
  { code: '12', name: 'Arunachal Pradesh', abbr: 'AR' },
  { code: '13', name: 'Nagaland', abbr: 'NL' },
  { code: '14', name: 'Manipur', abbr: 'MN' },
  { code: '15', name: 'Mizoram', abbr: 'MZ' },
  { code: '16', name: 'Tripura', abbr: 'TR' },
  { code: '17', name: 'Meghalaya', abbr: 'ML' },
  { code: '18', name: 'Assam', abbr: 'AS' },
  { code: '19', name: 'West Bengal', abbr: 'WB' },
  { code: '20', name: 'Jharkhand', abbr: 'JH' },
  { code: '21', name: 'Odisha', abbr: 'OR' },
  { code: '22', name: 'Chhattisgarh', abbr: 'CG' },
  { code: '23', name: 'Madhya Pradesh', abbr: 'MP' },
  { code: '24', name: 'Gujarat', abbr: 'GJ' },
  {
    code: '26',
    name: 'Dadra & Nagar Haveli and Daman & Diu',
    abbr: 'DH',
    isUnionTerritory: true,
  },
  { code: '27', name: 'Maharashtra', abbr: 'MH' },
  { code: '29', name: 'Karnataka', abbr: 'KA' },
  { code: '30', name: 'Goa', abbr: 'GA' },
  { code: '31', name: 'Lakshadweep', abbr: 'LD', isUnionTerritory: true },
  { code: '32', name: 'Kerala', abbr: 'KL' },
  { code: '33', name: 'Tamil Nadu', abbr: 'TN' },
  { code: '34', name: 'Puducherry', abbr: 'PY', isUnionTerritory: true },
  { code: '35', name: 'Andaman & Nicobar Islands', abbr: 'AN', isUnionTerritory: true },
  { code: '36', name: 'Telangana', abbr: 'TS' },
  { code: '37', name: 'Andhra Pradesh', abbr: 'AP' },
  { code: '38', name: 'Ladakh', abbr: 'LA', isUnionTerritory: true },
  { code: '96', name: 'Other Country', abbr: 'OC' },
  { code: '97', name: 'Other Territory', abbr: 'OT' },
  { code: '99', name: 'Centre Jurisdiction', abbr: 'CJ' },
]);

const BY_CODE: ReadonlyMap<string, GstState> = new Map(
  GST_STATES.map((s) => [s.code, s]),
);

const BY_ABBR: ReadonlyMap<string, GstState> = new Map(
  GST_STATES.map((s) => [s.abbr, s]),
);

const BY_NAME: ReadonlyMap<string, GstState> = new Map(
  GST_STATES.map((s) => [normaliseName(s.name), s]),
);

function normaliseName(name: string): string {
  // "Jammu & Kashmir", "jammu and kashmir" and "Jammu  &  Kashmir" are one
  // state. Users type all three.
  return name
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z]+/g, ' ')
    .trim();
}

/** The state for an allotted code, or null. Codes only -- no guessing. */
export function findStateByCode(
  code: string | null | undefined,
): GstState | null {
  if (code === null || code === undefined) return null;

  const trimmed = String(code).trim();
  if (!/^\d{1,2}$/.test(trimmed)) return null;

  return BY_CODE.get(trimmed.padStart(2, '0')) ?? null;
}

/** True when the code is one a tenant may pick as a place of supply. */
export function isSelectableStateCode(code: string | null | undefined): boolean {
  const state = findStateByCode(code);
  return state !== null && state.code !== '99';
}

/**
 * Resolves whatever the user actually typed into an allotted code.
 *
 * Accepts the code itself, the alpha abbreviation, or the state's name. This
 * exists for the backfill and for CSV import, **not** for the API: the API
 * takes a code from the master and rejects anything else, because accepting
 * free text at the boundary is how four spellings of Maharashtra get stored.
 * Returns null rather than a best guess.
 */
export function resolveStateInput(
  input: string | null | undefined,
): GstState | null {
  if (input === null || input === undefined) return null;

  const raw = String(input).trim();
  if (raw === '') return null;

  const byCode = findStateByCode(raw);
  if (byCode) return byCode;

  const upper = raw.toUpperCase();
  const byAbbr = BY_ABBR.get(upper);
  if (byAbbr) return byAbbr;

  return BY_NAME.get(normaliseName(raw)) ?? null;
}

/** The display name for a stored code: "27" reads as "Maharashtra (27)". */
export function describeStateCode(code: string | null | undefined): string {
  const state = findStateByCode(code);
  if (!state) return 'Unknown';
  return `${state.name} (${state.code})`;
}

/**
 * Whether a GSTIN is well-formed, and whether its state code is allotted.
 *
 * This checks shape and the state master, **not** the checksum: the 15th
 * character is a mod-36 check digit, and validating it would reject a GSTIN
 * that a user has read correctly off a supplier's invoice where our own
 * character table is wrong. A shape-and-state check catches every realistic
 * typo (wrong length, letters where digits belong, a state code that does not
 * exist) without ever refusing a real GSTIN. The portal is the authority on
 * the check digit, and Phase 2's GSTIN verification call is where that
 * belongs.
 */
export interface GstinCheck {
  valid: boolean;
  stateCode: string | null;
  /** Why it failed, for a message the user can act on. */
  reason?: 'LENGTH' | 'SHAPE' | 'STATE_NOT_ALLOTTED';
}

const GSTIN_SHAPE = /^\d{2}[A-Z]{5}\d{4}[A-Z]\d[A-Z0-9]{2}$/;

export function checkGstin(gstin: string | null | undefined): GstinCheck {
  if (!gstin) return { valid: false, stateCode: null, reason: 'LENGTH' };

  const trimmed = String(gstin).trim().toUpperCase();
  if (trimmed.length !== 15) {
    return { valid: false, stateCode: null, reason: 'LENGTH' };
  }
  if (!GSTIN_SHAPE.test(trimmed)) {
    return { valid: false, stateCode: null, reason: 'SHAPE' };
  }

  const state = findStateByCode(trimmed.slice(0, 2));
  if (!state) {
    return { valid: false, stateCode: null, reason: 'STATE_NOT_ALLOTTED' };
  }

  return { valid: true, stateCode: state.code };
}
