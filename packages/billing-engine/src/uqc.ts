/**
 * Unit Quantity Codes: the statutory unit names a GST return will accept.
 *
 * WHY A MAPPING AND NOT THE UNIT ITSELF
 * `Product.unit` is a free-ish text field that holds what a shopkeeper calls
 * the unit -- measured on 9 Dec 2026, five values across 46 products: PCS,
 * KG, LTR, BOX, MTR. Three of those happen to be valid UQCs and **two are
 * not**: the statutory code for a kilogram is `KGS`, not `KG`, and a metre is
 * `MTR` only by luck of spelling. `computeDocumentTotals` passed `unit`
 * straight through as the line's `uqc`, so every kilogram line in the system
 * carries a code the HSN summary of a GSTR-1 rejects.
 *
 * That is the whole reason this file exists. The failure is quiet: the return
 * is generated, the portal's offline utility rejects the HSN summary, and the
 * cause is a three-character string nobody looked at.
 *
 * WHAT A WRONG UQC COSTS, VERSUS A MISSING ONE
 * Missing, the HSN summary row cannot be built and a generator refuses it --
 * loud, and fixable. Wrong, the row is built and filed with a unit that does
 * not match what the buyer reported, which is a reconciliation mismatch that
 * surfaces at the buyer's end months later. So `toUqc` returns null for
 * anything it does not recognise rather than guessing at the nearest code,
 * and the backfill reports those instead of filling them.
 *
 * THE LIST
 * The CBIC's UQC list runs to about 36 entries. Only the ones a tenant of this
 * product could plausibly use are mapped, plus every alias those units are
 * actually typed as. An unmapped unit is a reported gap, not a silent guess.
 *
 * See docs/ACCOUNTING_ROADMAP.md section 5, Phase 2 workstream 1.
 */

export interface Uqc {
  /** The statutory code, as a return must carry it. */
  code: string;
  /** What it means, for a picker. */
  label: string;
}

/** The statutory codes this product knows how to emit. */
export const UQCS: readonly Uqc[] = Object.freeze([
  { code: 'BAG', label: 'Bags' },
  { code: 'BOX', label: 'Box' },
  { code: 'BTL', label: 'Bottles' },
  { code: 'BDL', label: 'Bundles' },
  { code: 'CAN', label: 'Cans' },
  { code: 'CTN', label: 'Cartons' },
  { code: 'CMS', label: 'Centimetres' },
  { code: 'DOZ', label: 'Dozens' },
  { code: 'DRM', label: 'Drums' },
  { code: 'GMS', label: 'Grammes' },
  { code: 'GRS', label: 'Gross' },
  { code: 'KGS', label: 'Kilograms' },
  { code: 'KLR', label: 'Kilolitre' },
  { code: 'KME', label: 'Kilometre' },
  { code: 'LTR', label: 'Litres' },
  { code: 'MTR', label: 'Metres' },
  { code: 'MLT', label: 'Millilitre' },
  { code: 'MTS', label: 'Metric Tonne' },
  { code: 'NOS', label: 'Numbers' },
  { code: 'PAC', label: 'Packs' },
  { code: 'PCS', label: 'Pieces' },
  { code: 'PRS', label: 'Pairs' },
  { code: 'QTL', label: 'Quintal' },
  { code: 'ROL', label: 'Rolls' },
  { code: 'SET', label: 'Sets' },
  { code: 'SQF', label: 'Square Feet' },
  { code: 'SQM', label: 'Square Metres' },
  { code: 'TBS', label: 'Tablets' },
  { code: 'TGM', label: 'Ten Gross' },
  { code: 'THD', label: 'Thousands' },
  { code: 'TON', label: 'Tonnes' },
  { code: 'TUB', label: 'Tubes' },
  { code: 'UGS', label: 'US Gallons' },
  { code: 'UNT', label: 'Units' },
  { code: 'YDS', label: 'Yards' },
  { code: 'OTH', label: 'Others' },
]);

const UQC_CODES: ReadonlySet<string> = new Set(UQCS.map((u) => u.code));

/**
 * How the units people actually type map onto statutory codes.
 *
 * The two that matter for live data are `KG` → `KGS` and the bare `L` → `LTR`.
 * The rest are here because a free-text field collects them: a tenant typing
 * "pieces", "pc", "nos" and "no." means one code, and an HSN summary that
 * groups by UQC must not report four units for one product line.
 *
 * `OTH` is never an alias target. A unit nobody mapped is a gap to report, and
 * filing it as "Others" is how a return passes validation while saying
 * nothing true.
 */
const ALIASES: Readonly<Record<string, string>> = Object.freeze({
  // Mass. KG is the live one: four products use it today.
  KG: 'KGS',
  KGM: 'KGS',
  KILO: 'KGS',
  KILOS: 'KGS',
  KILOGRAM: 'KGS',
  KILOGRAMS: 'KGS',
  GM: 'GMS',
  GRAM: 'GMS',
  GRAMS: 'GMS',
  G: 'GMS',
  MT: 'MTS',
  TONNE: 'TON',
  TONNES: 'TON',
  QUINTAL: 'QTL',

  // Volume.
  L: 'LTR',
  LT: 'LTR',
  LTRS: 'LTR',
  LITRE: 'LTR',
  LITRES: 'LTR',
  LITER: 'LTR',
  LITERS: 'LTR',
  ML: 'MLT',
  MLS: 'MLT',

  // Count. The commonest free-text mess.
  PC: 'PCS',
  PCE: 'PCS',
  PIECE: 'PCS',
  PIECES: 'PCS',
  EA: 'PCS',
  EACH: 'PCS',
  NO: 'NOS',
  'NO.': 'NOS',
  NUMBER: 'NOS',
  NUMBERS: 'NOS',
  UNIT: 'UNT',
  UNITS: 'UNT',
  PAIR: 'PRS',
  PAIRS: 'PRS',
  DOZEN: 'DOZ',
  DZ: 'DOZ',
  THOUSAND: 'THD',

  // Length and area.
  M: 'MTR',
  METER: 'MTR',
  METERS: 'MTR',
  METRE: 'MTR',
  METRES: 'MTR',
  CM: 'CMS',
  KM: 'KME',
  FT: 'SQF',
  SQFT: 'SQF',
  'SQ FT': 'SQF',
  SQMT: 'SQM',
  SQMTR: 'SQM',
  'SQ M': 'SQM',
  'SQ MTR': 'SQM',
  YARD: 'YDS',
  YARDS: 'YDS',

  // Packaging.
  BOXES: 'BOX',
  BAGS: 'BAG',
  BOTTLE: 'BTL',
  BOTTLES: 'BTL',
  PACK: 'PAC',
  PACKET: 'PAC',
  PACKETS: 'PAC',
  PKT: 'PAC',
  CARTON: 'CTN',
  CARTONS: 'CTN',
  BUNDLE: 'BDL',
  BUNDLES: 'BDL',
  ROLL: 'ROL',
  ROLLS: 'ROL',
  SETS: 'SET',
  TUBE: 'TUB',
  TUBES: 'TUB',
  TABLET: 'TBS',
  TABLETS: 'TBS',
  CANS: 'CAN',
  DRUM: 'DRM',
  DRUMS: 'DRM',
});

/**
 * The statutory UQC for a unit as a user wrote it, or null.
 *
 * Null is a deliberate outcome and the caller must handle it: a return that
 * needs a UQC should refuse the line, and a backfill should report it. Do not
 * default it to `OTH` -- that passes portal validation while telling the
 * portal nothing true, and the mismatch lands at the buyer's end.
 */
export function toUqc(unit: string | null | undefined): string | null {
  if (unit === null || unit === undefined) return null;

  const trimmed = String(unit).trim().toUpperCase();
  if (trimmed === '') return null;

  if (UQC_CODES.has(trimmed)) return trimmed;

  const aliased = ALIASES[trimmed];
  if (aliased) return aliased;

  // "KG." and "PCS." -- a trailing full stop is punctuation, not a unit.
  const stripped = trimmed.replace(/\.$/, '');
  if (stripped !== trimmed) {
    if (UQC_CODES.has(stripped)) return stripped;
    if (ALIASES[stripped]) return ALIASES[stripped];
  }

  return null;
}

/** True when the string is already a statutory code. */
export function isUqc(code: string | null | undefined): boolean {
  if (code === null || code === undefined) return false;
  return UQC_CODES.has(String(code).trim().toUpperCase());
}

/** "KGS — Kilograms", for a picker. Empty string when unmapped. */
export function describeUqc(code: string | null | undefined): string {
  if (code === null || code === undefined) return '';
  const normalised = String(code).trim().toUpperCase();
  const match = UQCS.find((u) => u.code === normalised);
  return match ? `${match.code} — ${match.label}` : '';
}
