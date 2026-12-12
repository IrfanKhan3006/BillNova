/**
 * A starter list of HSN and SAC codes for the product form's datalist.
 *
 * Mirrors `HSN_STARTER_SET` in the engine, for the same reason
 * `gstStates.ts` mirrors the state master: the web app does not depend on the
 * engine workspace, and a prebuilt standalone web build is not the place to
 * start.
 *
 * Deliberately offered through a `<datalist>` and not a `<select>`. The real
 * directory runs to thousands of codes and changes with every GST council
 * meeting, so any list shipped here is incomplete by the week after it is
 * written. A closed dropdown would force a user to pick a code that is wrong
 * for their product; an open field with suggestions lets them type the right
 * one. The API validates the shape either way.
 */
export interface HsnSuggestion {
  code: string;
  label: string;
}

export const HSN_SUGGESTIONS: readonly HsnSuggestion[] = [
  { code: '4901', label: '4901 — Printed books, brochures and leaflets' },
  { code: '4820', label: '4820 — Registers, notebooks and account books' },
  { code: '3926', label: '3926 — Articles of plastics' },
  { code: '3920', label: '3920 — Plastic sheets, film and strip' },
  { code: '4004', label: '4004 — Reclaimed rubber, waste and scrap' },
  { code: '4005', label: '4005 — Compounded rubber, unvulcanised' },
  { code: '4011', label: '4011 — New pneumatic tyres, of rubber' },
  { code: '4016', label: '4016 — Other articles of vulcanised rubber' },
  { code: '7117', label: '7117 — Imitation jewellery' },
  { code: '7113', label: '7113 — Jewellery of precious metal' },
  { code: '6911', label: '6911 — Tableware and kitchenware, of porcelain' },
  { code: '7013', label: '7013 — Glassware for table, kitchen or office' },
  { code: '9503', label: '9503 — Toys, puzzles and models' },
  { code: '4202', label: '4202 — Trunks, suitcases, handbags and wallets' },
  { code: '3304', label: '3304 — Beauty and make-up preparations' },
  { code: '3305', label: '3305 — Preparations for use on the hair' },
  { code: '3401', label: '3401 — Soap and organic surface-active products' },
  { code: '3004', label: '3004 — Medicaments, in measured doses' },
  { code: '9018', label: '9018 — Medical, surgical and dental instruments' },
  { code: '1701', label: '1701 — Cane or beet sugar' },
  { code: '6109', label: '6109 — T-shirts, singlets and vests, knitted' },
  { code: '6203', label: "6203 — Men's suits, trousers and shorts" },
  { code: '6204', label: "6204 — Women's suits, dresses and skirts" },
  { code: '996511', label: '996511 — Road transport of goods (service)' },
  { code: '996411', label: '996411 — Local passenger transport (service)' },
  { code: '998313', label: '998313 — IT consulting (service)' },
  { code: '998361', label: '998361 — Advertising services' },
  { code: '999721', label: '999721 — Hairdressing and beauty treatment' },
  { code: '999312', label: '999312 — Medical and health services' },
  { code: '998551', label: '998551 — Tour operator and travel agency' },
  { code: '997212', label: '997212 — Renting of non-residential property' },
  { code: '998714', label: '998714 — Maintenance and repair of goods' },
  { code: '999799', label: '999799 — Other services n.e.c.' },
];
