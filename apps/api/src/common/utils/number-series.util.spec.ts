import {
  allocateFromSeries,
  allocateUnusedFromSeries,
} from './number-series.util';

/**
 * The allocator, against a fake that stands in for the single atomic
 * `UPDATE ... RETURNING`.
 *
 * What is being tested is the contract the document services rely on: one
 * number per call, the configured format, null (not an error) for an unseeded
 * tenant, and a series that walks past numbers already taken.
 */

interface Series {
  prefix: string;
  separator: string;
  padding: number;
  nextNumber: number;
  resetAnnually: boolean;
  fiscalYearId: string | null;
}

function fakeDb(rows: Series[]) {
  const calls: string[] = [];

  const db = {
    rows,
    async $queryRawUnsafe<T>(sql: string, ...params: unknown[]): Promise<T> {
      calls.push(sql);
      const [, documentType] = params as [string, string];
      const wantsNull = sql.includes('"fiscalYearId" IS NULL');
      const fiscalYearId = wantsNull ? null : (params[2] as string);

      // The fake knows nothing about document types beyond matching one row
      // per call, which is all the real unique index allows.
      const row = rows.find(
        (r) => r.fiscalYearId === fiscalYearId && documentType !== undefined,
      );
      if (!row) return [] as unknown as T;

      const counter = row.nextNumber;
      row.nextNumber += 1; // the RETURNING "nextNumber" - 1 semantics
      return [
        {
          prefix: row.prefix,
          separator: row.separator,
          padding: row.padding,
          resetAnnually: row.resetAnnually,
          counter,
        },
      ] as unknown as T;
    },
  };

  return { db, calls };
}

const base: Series = {
  prefix: 'INV',
  separator: '-',
  padding: 5,
  nextNumber: 64,
  resetAnnually: false,
  fiscalYearId: null,
};

describe('allocateFromSeries', () => {
  it('returns null for a tenant with no series, rather than throwing', async () => {
    // This is the case for all 17 live tenants, and it is what makes the
    // switchover safe: the caller falls back to the legacy counter.
    const { db } = fakeDb([]);
    await expect(allocateFromSeries(db, 't1', 'INVOICE')).resolves.toBeNull();
  });

  it('formats the number from the series row', async () => {
    const { db } = fakeDb([{ ...base }]);
    await expect(allocateFromSeries(db, 't1', 'INVOICE')).resolves.toEqual({
      counter: 64,
      documentNumber: 'INV-00064',
    });
  });

  it('hands out consecutive numbers, never the same one twice', async () => {
    const { db } = fakeDb([{ ...base }]);
    const first = await allocateFromSeries(db, 't1', 'INVOICE');
    const second = await allocateFromSeries(db, 't1', 'INVOICE');
    expect([first?.documentNumber, second?.documentNumber]).toEqual([
      'INV-00064',
      'INV-00065',
    ]);
  });

  it('honours a custom separator and padding', async () => {
    const { db } = fakeDb([
      { ...base, prefix: 'BILL', separator: '/', padding: 3 },
    ]);
    await expect(allocateFromSeries(db, 't1', 'INVOICE')).resolves.toMatchObject(
      { documentNumber: 'BILL/064' },
    );
  });

  it('never truncates a counter past its padding', async () => {
    // 100000 invoices in, the number grows a digit rather than wrapping round
    // to collide with INV-00000.
    const { db } = fakeDb([{ ...base, nextNumber: 100000 }]);
    await expect(allocateFromSeries(db, 't1', 'INVOICE')).resolves.toMatchObject(
      { documentNumber: 'INV-100000' },
    );
  });

  it('embeds the fiscal-year label only when the series resets annually', async () => {
    const annual = fakeDb([{ ...base, resetAnnually: true }]);
    await expect(
      allocateFromSeries(annual.db, 't1', 'INVOICE', {
        fiscalYearLabel: '26-27',
      }),
    ).resolves.toMatchObject({ documentNumber: 'INV-26-27-00064' });

    const continuous = fakeDb([{ ...base, resetAnnually: false }]);
    await expect(
      allocateFromSeries(continuous.db, 't1', 'INVOICE', {
        fiscalYearLabel: '26-27',
      }),
    ).resolves.toMatchObject({ documentNumber: 'INV-00064' });
  });

  it('matches on NULL fiscalYearId for the continuous series', async () => {
    // A `= NULL` comparison would match nothing and silently send every
    // tenant down the fallback path, so the SQL has to say IS NULL.
    const { db, calls } = fakeDb([{ ...base }]);
    await allocateFromSeries(db, 't1', 'INVOICE');
    expect(calls[0]).toContain('"fiscalYearId" IS NULL');
    expect(calls[0]).not.toContain('"fiscalYearId" = NULL');
  });

  it('binds the tenant and document type as parameters', async () => {
    const { db, calls } = fakeDb([{ ...base }]);
    await allocateFromSeries(db, "t'1", 'INVOICE');
    expect(calls[0]).toContain('"tenantId" = $1');
    expect(calls[0]).not.toContain("t'1");
  });
});

describe('allocateUnusedFromSeries', () => {
  it('walks the series forward past numbers already taken', async () => {
    // A series seeded too low, or a bill numbered by hand: the first two
    // numbers exist, so the third is the one used.
    const { db } = fakeDb([{ ...base }]);
    const taken = new Set(['INV-00064', 'INV-00065']);

    await expect(
      allocateUnusedFromSeries(db as never, 't1', 'INVOICE', async (n) =>
        taken.has(n),
      ),
    ).resolves.toMatchObject({ documentNumber: 'INV-00066' });
  });

  it('returns null without consulting the document table when unseeded', async () => {
    const { db } = fakeDb([]);
    const isTaken = jest.fn(async () => false);

    await expect(
      allocateUnusedFromSeries(db as never, 't1', 'INVOICE', isTaken),
    ).resolves.toBeNull();
    expect(isTaken).not.toHaveBeenCalled();
  });

  it('gives up rather than looping forever on a misconfigured series', async () => {
    const { db } = fakeDb([{ ...base }]);

    await expect(
      allocateUnusedFromSeries(
        db as never,
        't1',
        'INVOICE',
        async () => true, // every number is taken
        {},
        3,
      ),
    ).rejects.toThrow(/after 3 attempts/);
  });
});
