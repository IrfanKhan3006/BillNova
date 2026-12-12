/**
 * HSN and SAC codes: what they are, which lengths are legal, and whether a
 * tenant is obliged to report them.
 *
 * WHY VALIDATION IS THE SMALL PART
 * Measured on 9 Dec 2026, **all 46 live products had no HSN code**. So the
 * problem is not that users enter bad codes; it is that nobody enters codes at
 * all, and a validator on an empty field achieves nothing. A product that
 * cannot state its HSN cannot appear in a GSTR-1 HSN summary, and the summary
 * is mandatory above a turnover threshold.
 *
 * This module therefore does three things, in order of how much they matter:
 *   1. says how many digits a given tenant must report (the rule most people
 *      get wrong, because it depends on turnover, not on the product);
 *   2. validates shape and length without pretending to know the full code
 *      list, which runs to thousands of entries and changes with every
 *      council meeting;
 *   3. carries a small, labelled starter set for the categories these tenants
 *      actually sell, so a picker has something in it on day one.
 *
 * WHAT IS DELIBERATELY NOT HERE
 * The complete HSN directory. Shipping a stale copy of thousands of codes
 * invites a user to pick a code that was withdrawn, and a withdrawn code is
 * rejected at filing with no clue why. The starter set is explicitly a
 * starting point and `isKnownHsn` is not used for validation -- a code absent
 * from it is accepted if it is well-formed, because the directory here is
 * incomplete by design and the tenant's CA knows their codes better than this
 * file does.
 *
 * SAC versus HSN: services carry a SAC, which is a 6-digit code beginning 99.
 * The same column holds both, which is how the portal does it too.
 *
 * See docs/ACCOUNTING_ROADMAP.md section 5, Phase 2 workstream 1.
 */

/**
 * Turnover thresholds, in rupees, that decide how many HSN digits a tenant
 * must report on a B2B supply.
 *
 * Statutory, so named rather than inlined. Current rule: up to 5 crore, 4
 * digits on B2B and optional on B2C; above 5 crore, 6 digits. 8 digits is
 * mandatory only for notified goods (chemicals and a few others) and for
 * exports, which this module reports as a requirement it cannot determine
 * from turnover alone.
 */
export const HSN_DIGIT_THRESHOLD = 50000000; // 5 crore

export type HsnDigits = 4 | 6 | 8;

export interface HsnRequirement {
  /** The minimum number of digits this tenant must report. */
  minDigits: HsnDigits;
  /** Whether the HSN summary is mandatory for them at all. */
  summaryMandatory: boolean;
  /**
   * True when the answer cannot be decided from turnover: notified goods and
   * exports need 8 digits regardless. The caller must not treat this as
   * "4 is fine".
   */
  needsGoodsCheck: boolean;
}

/**
 * How many HSN digits a tenant must report, from their aggregate turnover.
 *
 * The rule people get wrong: it is the *tenant's* turnover that decides the
 * digit count, not the product or the invoice value. A 200-rupee sale by a
 * 10-crore business needs 6 digits.
 */
export function hsnRequirement(
  aggregateTurnover: number | null | undefined,
): HsnRequirement {
  // An unknown turnover is treated as above the threshold. The conservative
  // direction is to ask for more digits: a 6-digit code satisfies a 4-digit
  // obligation, and the reverse is a rejected return.
  if (aggregateTurnover === null || aggregateTurnover === undefined) {
    return { minDigits: 6, summaryMandatory: true, needsGoodsCheck: true };
  }

  if (aggregateTurnover > HSN_DIGIT_THRESHOLD) {
    return { minDigits: 6, summaryMandatory: true, needsGoodsCheck: true };
  }

  return { minDigits: 4, summaryMandatory: true, needsGoodsCheck: true };
}

export interface HsnCheck {
  valid: boolean;
  /** The code, digits only, as it should be stored. */
  code: string | null;
  /** How many digits it carries. */
  digits: number | null;
  /** True when the code is a SAC (a service), which begins 99. */
  isService: boolean;
  reason?: 'EMPTY' | 'NON_NUMERIC' | 'BAD_LENGTH' | 'TOO_FEW_DIGITS';
}

/**
 * Validates an HSN or SAC code's shape, and optionally its length against a
 * tenant's obligation.
 *
 * Legal lengths are 4, 6 and 8 digits. 2 is not reportable on an invoice even
 * though it is a real chapter heading, and anything else is a typo. Spaces and
 * dots are stripped, because users type "6109.10" off a rate notification.
 */
export function checkHsn(
  input: string | null | undefined,
  minDigits?: HsnDigits,
): HsnCheck {
  const base: HsnCheck = {
    valid: false,
    code: null,
    digits: null,
    isService: false,
  };

  if (input === null || input === undefined) {
    return { ...base, reason: 'EMPTY' };
  }

  const stripped = String(input).trim().replace(/[\s.\-]/g, '');
  if (stripped === '') return { ...base, reason: 'EMPTY' };

  if (!/^\d+$/.test(stripped)) return { ...base, reason: 'NON_NUMERIC' };

  const digits = stripped.length;
  if (digits !== 4 && digits !== 6 && digits !== 8) {
    return { ...base, digits, reason: 'BAD_LENGTH' };
  }

  const isService = stripped.startsWith('99');

  if (minDigits !== undefined && digits < minDigits) {
    return {
      ...base,
      code: stripped,
      digits,
      isService,
      reason: 'TOO_FEW_DIGITS',
    };
  }

  return { valid: true, code: stripped, digits, isService };
}

/** A human-readable reason a code was refused. */
export function hsnMessage(check: HsnCheck, minDigits?: HsnDigits): string {
  switch (check.reason) {
    case 'EMPTY':
      return 'Enter an HSN code for goods, or a SAC for a service.';
    case 'NON_NUMERIC':
      return 'An HSN code is digits only, for example 6109 or 610910.';
    case 'BAD_LENGTH':
      return `An HSN code has 4, 6 or 8 digits. This one has ${check.digits}.`;
    case 'TOO_FEW_DIGITS':
      return `Your turnover requires at least ${minDigits ?? 6} digits. This code has ${check.digits}.`;
    default:
      return 'That is not a valid HSN or SAC code.';
  }
}

export interface HsnSuggestion {
  code: string;
  label: string;
  /** True for a SAC. */
  isService?: boolean;
}

/**
 * A starter set, for the trades these tenants are actually in.
 *
 * Deliberately short and deliberately 4-digit: a 4-digit heading is correct
 * for a business under 5 crore, which every live tenant is, and extending to 6
 * digits is a decision about the specific good that only the seller can make.
 * Picking from this list is meant to be the start of a conversation with a CA,
 * not a substitute for one.
 *
 * The tenant mix driving this list: traders, a gift emporium, book
 * distributors, a salon, a clinic, a polymer trader, and a tour operator.
 */
export const HSN_STARTER_SET: readonly HsnSuggestion[] = Object.freeze([
  // Goods the live tenants sell.
  { code: '4901', label: 'Printed books, brochures and leaflets' },
  { code: '4820', label: 'Registers, notebooks and account books' },
  { code: '3926', label: 'Articles of plastics' },
  { code: '3920', label: 'Plastic sheets, film and strip' },
  { code: '4011', label: 'New pneumatic tyres, of rubber' },
  { code: '4016', label: 'Other articles of vulcanised rubber' },
  { code: '7117', label: 'Imitation jewellery' },
  { code: '7113', label: 'Jewellery of precious metal' },
  { code: '6911', label: 'Tableware and kitchenware, of porcelain' },
  { code: '7013', label: 'Glassware for table, kitchen or office' },
  { code: '9503', label: 'Toys, puzzles and models' },
  { code: '4202', label: 'Trunks, suitcases, handbags and wallets' },
  { code: '3304', label: 'Beauty and make-up preparations' },
  { code: '3305', label: 'Preparations for use on the hair' },
  { code: '3401', label: 'Soap and organic surface-active products' },
  { code: '3004', label: 'Medicaments, in measured doses' },
  { code: '9018', label: 'Medical, surgical and dental instruments' },
  { code: '1701', label: 'Cane or beet sugar' },
  { code: '6109', label: 'T-shirts, singlets and vests, knitted' },
  { code: '6203', label: "Men's suits, trousers and shorts" },
  { code: '6204', label: "Women's suits, dresses and skirts" },

  // Services. A SAC, six digits, beginning 99.
  { code: '996511', label: 'Road transport of goods', isService: true },
  { code: '996411', label: 'Local passenger transport by road', isService: true },
  { code: '998313', label: 'Information technology consulting', isService: true },
  { code: '998361', label: 'Advertising services', isService: true },
  { code: '999721', label: 'Hairdressing and beauty treatment', isService: true },
  { code: '999312', label: 'Medical and health services', isService: true },
  { code: '998551', label: 'Tour operator and travel agency services', isService: true },
  { code: '997212', label: 'Rental or leasing of non-residential property', isService: true },
  { code: '998714', label: 'Maintenance and repair of goods', isService: true },
  { code: '999799', label: 'Other services n.e.c.', isService: true },
]);

/**
 * True when a code is in the starter set.
 *
 * **Not used for validation**, and must not be: the set is incomplete by
 * design, so treating absence as invalid would refuse most real codes. It is
 * for telling a user "this is one we recognise" and nothing more.
 */
export function isKnownHsn(code: string | null | undefined): boolean {
  const check = checkHsn(code);
  if (!check.valid) return false;
  return HSN_STARTER_SET.some((h) => h.code === check.code);
}
