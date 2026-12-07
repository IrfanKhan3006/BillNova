import { PrismaClient } from '@prisma/client';

import {
  allocateFromSeries,
  allocateUnusedFromSeries,
} from './number-series.util';

/**
 * The claim the unit tests cannot make: that the allocator is actually atomic
 * against a real Postgres, so two concurrent callers cannot be handed the same
 * number. The fake in `number-series.util.spec.ts` is single-threaded by
 * construction and would pass even if the SQL had a read-then-write race.
 *
 * Needs a throwaway database, so it is skipped unless one is named:
 *
 *   docker exec billing-postgres psql -U postgres \
 *     -c 'CREATE DATABASE numseries_rehearsal'
 *   docker exec billing-postgres pg_dump -U postgres --schema-only billnova \
 *     | docker exec -i billing-postgres psql -U postgres -d numseries_rehearsal
 *   NUMBER_SERIES_TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/numseries_rehearsal \
 *     npx jest number-series.concurrency
 *
 * It creates its own tenant and cleans up after itself. Never point it at a
 * database with real data in it: it writes.
 */

const url = process.env.NUMBER_SERIES_TEST_DATABASE_URL;
const describeIfDb = url ? describe : describe.skip;

describeIfDb('allocateFromSeries against Postgres', () => {
  // Built in `beforeAll`, not here: a skipped `describe` still evaluates its
  // body, and constructing a client with no URL throws -- which would turn
  // "no database configured" into a failing suite on every ordinary run.
  let prisma: PrismaClient;
  const tenantId = `t-conc-${Date.now()}`;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });

    await prisma.$executeRawUnsafe(
      `INSERT INTO "tenants" ("id", "name", "slug", "createdAt", "updatedAt")
       VALUES ($1, 'Concurrency Test', $2, now(), now())`,
      tenantId,
      tenantId,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO "number_series"
         ("id", "tenantId", "documentType", "prefix", "separator", "padding",
          "nextNumber", "fiscalYearId", "resetAnnually", "createdAt", "updatedAt")
       VALUES (gen_random_uuid()::text, $1, 'INVOICE', 'INV', '-', 5, 1, NULL,
               false, now(), now())`,
      tenantId,
    );
  });

  afterAll(async () => {
    await prisma.$executeRawUnsafe(
      `DELETE FROM "number_series" WHERE "tenantId" = $1`,
      tenantId,
    );
    await prisma.$executeRawUnsafe(`DELETE FROM "tenants" WHERE "id" = $1`, tenantId);
    await prisma.$disconnect();
  });

  it('never hands the same number to two concurrent callers', async () => {
    const results = await Promise.all(
      Array.from({ length: 50 }, () =>
        allocateFromSeries(prisma, tenantId, 'INVOICE'),
      ),
    );

    const numbers = results.map((r) => r!.documentNumber);
    expect(new Set(numbers).size).toBe(50);

    // And the series is consecutive with no gaps, which the row lock gives us
    // for free and a read-then-write loop would not.
    const counters = results.map((r) => r!.counter).sort((a, b) => a - b);
    expect(counters).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  });

  it('returns null for a tenant with no series row', async () => {
    await expect(
      allocateFromSeries(prisma, 't-does-not-exist', 'INVOICE'),
    ).resolves.toBeNull();
  });

  it('walks past a number the document table already holds', async () => {
    const taken = new Set(['INV-00051', 'INV-00052']);
    await expect(
      allocateUnusedFromSeries(prisma as never, tenantId, 'INVOICE', async (n) =>
        taken.has(n),
      ),
    ).resolves.toMatchObject({ documentNumber: 'INV-00053' });
  });
});
