import { buildExpensePosting } from './expenses';
import { postDocument } from './posting';
import type { JournalLine } from './ledger';

const base = {
  sourceId: 'e1',
  number: 'EXP-1',
  date: new Date('2026-12-15'),
  expenseLedgerCode: 'RENT',
  taxableValue: 10000,
  tax: { cgst: 900, sgst: 900, igst: 0, cess: 0 },
  itcEligible: true,
  settlement: 'cash' as const,
};

describe('cost centre on a posting', () => {
  it('survives buildExpensePosting', () => {
    // Regression: the builder constructs a fresh PostingDocument, so a field
    // it does not name is silently dropped. That is how the first version of
    // this shipped -- the expense stored its centre and not one journal line
    // carried it, so the cost-centre report was empty and said nothing was
    // wrong.
    const doc = buildExpensePosting({ ...base, costCentre: 'MKTG' });
    expect(doc.costCentre).toBe('MKTG');
  });

  it('reaches every line of the entry, not just the expense line', () => {
    const entry = postDocument(
      buildExpensePosting({ ...base, costCentre: 'MKTG' }),
    );

    expect(entry.lines.length).toBeGreaterThan(1);
    for (const line of entry.lines as JournalLine[]) {
      expect(line.costCentre).toBe('MKTG');
    }
  });

  it("keeps each centre's slice of the journal balanced on its own", () => {
    // The reason every line is tagged: a centre's lines must be a balanced
    // set of entries in their own right, or a per-centre P&L is impossible.
    const entry = postDocument(
      buildExpensePosting({ ...base, costCentre: 'MKTG' }),
    );

    const mine = (entry.lines as JournalLine[]).filter(
      (l) => l.costCentre === 'MKTG',
    );
    const dr = mine.reduce((t, l) => t + Number(l.debit), 0);
    const cr = mine.reduce((t, l) => t + Number(l.credit), 0);

    expect(mine).toHaveLength(entry.lines.length);
    expect(dr).toBe(cr);
  });

  it('leaves lines untagged when no centre is given', () => {
    const entry = postDocument(buildExpensePosting(base));
    for (const line of entry.lines as JournalLine[]) {
      expect(line.costCentre).toBeUndefined();
    }
  });
});
