import { Prisma } from '@prisma/client';

/**
 * Maps a Prisma result type to the same shape with every `Decimal` replaced by
 * `number`, recursively.
 */
export type Plain<T> = T extends Prisma.Decimal
  ? number
  : T extends Date | Buffer
    ? T
    : // A mapped type over an array preserves tuple-ness, so the tuple a
      // `Promise.all` returns stays a tuple instead of collapsing into a
      // union of its element types.
      T extends readonly unknown[]
      ? { [K in keyof T]: Plain<T[K]> }
      : T extends object
        ? { [K in keyof T]: Plain<T[K]> }
        : T;

/**
 * Converts a Prisma result's Decimals to numbers, for code that only reads and
 * displays amounts rather than computing balances from them.
 *
 * When to use this, and when not to:
 *
 *   - Reporting and dashboard aggregates read amounts that were already
 *     rounded to 2dp on the way in and only sum them for display. Summing
 *     exact 2dp values as doubles is safe well past any figure this system
 *     will hold, and the authoritative financial statements do not come from
 *     here at all -- from Phase 1 they are derived from JournalLine, in
 *     Decimal end to end. So this conversion is appropriate there.
 *
 *   - Anything that writes an amount, computes tax, or will be posted to the
 *     ledger must stay on `Decimal` and use the helpers in `./money`. Do not
 *     reach for this to silence a compiler error on a write path; the error is
 *     telling you something true.
 *
 * See docs/ACCOUNTING_ROADMAP.md section 3 (F1).
 */
export function plain<T>(value: T): Plain<T> {
  return convert(value) as Plain<T>;
}

function convert(value: any, seen = new WeakSet<object>()): any {
  if (value === null || typeof value !== 'object') return value;

  if (Prisma.Decimal.isDecimal(value)) {
    return (value as Prisma.Decimal).toNumber();
  }

  if (value instanceof Date || Buffer.isBuffer(value)) return value;

  if (seen.has(value)) return value;
  seen.add(value);

  if (Array.isArray(value)) return value.map((v) => convert(v, seen));

  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;

  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(value)) out[k] = convert(v, seen);
  return out;
}
