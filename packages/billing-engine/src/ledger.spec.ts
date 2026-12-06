import {
  credit,
  debit,
  dropZeroLines,
  isBalanced,
  line,
  totalCredit,
  totalDebit,
} from './ledger';
import { money, toFixedString } from './money';

/**
 * Properties the posting engine's safety rests on. If any of these regress,
 * an unbalanced or unstorable entry becomes representable, and a Trial
 * Balance can acquire a residual -- see docs/ACCOUNTING_ROADMAP.md section 3.
 */

describe('balance checking is exact', () => {
  it('accepts an exactly balanced entry', () => {
    expect(
      isBalanced([
        debit('A', money('100.00')),
        credit('B', money('100.00')),
      ]),
    ).toBe(true);
  });

  it('rejects an entry out by a single paise', () => {
    expect(
      isBalanced([debit('A', money('100.00')), credit('B', money('99.99'))]),
    ).toBe(false);
  });

  it('rejects a drift that only shows once many lines are summed', () => {
    // Each line looks negligible on its own. The check sums first, so the
    // accumulated 0.50 is caught rather than tolerated line by line.
    const lines = [
      ...Array.from({ length: 50 }, () => debit('A', money('0.01'))),
      credit('B', money('0.00')),
    ];
    expect(toFixedString(totalDebit(lines))).toBe('0.50');
    expect(isBalanced(lines)).toBe(false);
  });
});

describe('lines are normalised to what the column can store', () => {
  it('rounds a sub-paise amount at construction, not at write time', () => {
    // Amount columns are DECIMAL(18,2). Rounding here means the in-memory
    // entry is identical to the row that will be stored, so an entry cannot
    // balance in memory and then fail to balance once persisted.
    const l = debit('A', money('100.001'));
    expect(toFixedString(l.debit)).toBe('100.00');
  });

  it('treats a sub-paise difference as balanced, because it cannot be stored', () => {
    expect(
      isBalanced([debit('A', money('100.001')), credit('B', money('100.00'))]),
    ).toBe(true);
  });
});

describe('sign handling', () => {
  it('flips a negative amount to the other side instead of storing a negative', () => {
    // A negative credit would tie arithmetically but is not bookkeeping, and
    // would corrupt the debit and credit columns of a Trial Balance.
    const l = line('A', 'CREDIT', money('-50.00'));
    expect(toFixedString(l.debit)).toBe('50.00');
    expect(toFixedString(l.credit)).toBe('0.00');
  });

  it('never puts an amount on both sides of one line', () => {
    for (const l of [
      line('A', 'DEBIT', money('10.00')),
      line('A', 'CREDIT', money('10.00')),
      line('A', 'DEBIT', money('-10.00')),
    ]) {
      expect(toFixedString(l.debit) === '0.00' || toFixedString(l.credit) === '0.00').toBe(true);
    }
  });
});

describe('zero lines', () => {
  it('drops lines that would post nothing', () => {
    const lines = dropZeroLines([
      debit('A', money('10.00')),
      debit('B', money('0')),
      credit('C', money('10.00')),
    ]);
    expect(lines).toHaveLength(2);
    expect(totalDebit(lines).equals(totalCredit(lines))).toBe(true);
  });
});
