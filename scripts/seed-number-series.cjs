#!/usr/bin/env node
/**
 * Seeds `number_series` for every tenant, from the prefix/counter columns the
 * tenants already number from.
 *
 * WHY THIS EXISTS
 * `number_series` is inert until a tenant has a row in it: the allocator
 * returns null and `generateDocumentNumber` keeps using the tenant columns.
 * So the table landing in the schema changed nothing, and this script is the
 * step that actually moves a tenant onto the atomic allocator.
 *
 * WHAT `nextNumber` IS SET TO
 *   max(tenant counter, rows actually in the document table) + 1
 *
 * The max matters. The counter and the row count disagree on real data --
 * deleted documents, imported documents, a counter reset -- and seeding from
 * the counter alone would hand out a number that already exists. Taking the
 * higher of the two can only skip numbers, never reuse one. The allocator
 * walks forward past a collision anyway, but it should never have to.
 *
 * Voucher types (JOURNAL, CONTRA, RECEIPT, PAYMENT) have no documents and no
 * tenant counter yet, so they are seeded at 1 -- Phase 1 needs them to exist.
 *
 * SAFE TO RE-RUN
 * A tenant that already has a series row for a document type is left alone,
 * including its prefix: once a tenant is live on a series, this script is not
 * allowed to move its numbering. Re-running only fills in what is missing.
 *
 * Usage:
 *   node scripts/seed-number-series.cjs            # dry run, reports only
 *   node scripts/seed-number-series.cjs --apply    # writes the rows
 *   node scripts/seed-number-series.cjs --tenant <id>   # one tenant only
 *
 * Requires DATABASE_URL and a generated Prisma client. Take a verified
 * pg_dump before running with --apply.
 *
 * See docs/ACCOUNTING_ROADMAP.md section 6.
 */
const { PrismaClient } = require('@prisma/client');

const APPLY = process.argv.includes('--apply');
const tenantFlag = process.argv.indexOf('--tenant');
const ONLY_TENANT = tenantFlag > -1 ? process.argv[tenantFlag + 1] : null;

const prisma = new PrismaClient();

/**
 * documentType -> where its current numbering lives.
 *
 * `table` is null for the voucher types, which have no documents yet.
 * `prefixColumn` / `counterColumn` are the tenant columns; null means there is
 * no legacy numbering to carry over.
 */
const SERIES = [
  { type: 'INVOICE',        table: 'invoices',          numberColumn: 'invoiceNumber',       prefixColumn: 'invoicePrefix',       counterColumn: 'invoiceCounter',       fallbackPrefix: 'INV' },
  { type: 'ADVANCE',        table: null,                numberColumn: null,                  prefixColumn: 'advancePrefix',       counterColumn: 'advanceCounter',       fallbackPrefix: 'ADV' },
  { type: 'PURCHASE',       table: 'purchase_invoices',  numberColumn: 'purchaseNumber',      prefixColumn: 'purchasePrefix',      counterColumn: 'purchaseCounter',      fallbackPrefix: 'PUR' },
  { type: 'QUOTATION',      table: 'quotations',         numberColumn: 'quotationNumber',     prefixColumn: 'quotationPrefix',     counterColumn: 'quotationCounter',     fallbackPrefix: 'QT'  },
  { type: 'SALES_ORDER',    table: 'sales_orders',       numberColumn: 'salesOrderNumber',    prefixColumn: 'salesOrderPrefix',    counterColumn: 'salesOrderCounter',    fallbackPrefix: 'SO'  },
  { type: 'PURCHASE_ORDER', table: 'purchase_orders',    numberColumn: 'purchaseOrderNumber', prefixColumn: 'purchaseOrderPrefix', counterColumn: 'purchaseOrderCounter', fallbackPrefix: 'PO'  },
  { type: 'CREDIT_NOTE',    table: 'credit_notes',       numberColumn: 'creditNoteNumber',    prefixColumn: 'creditNotePrefix',    counterColumn: 'creditNoteCounter',    fallbackPrefix: 'CN'  },
  { type: 'DEBIT_NOTE',     table: 'debit_notes',        numberColumn: 'debitNoteNumber',     prefixColumn: 'debitNotePrefix',     counterColumn: 'debitNoteCounter',     fallbackPrefix: 'DN'  },
  { type: 'CHALLAN',        table: 'delivery_challans',  numberColumn: 'challanNumber',       prefixColumn: 'challanPrefix',       counterColumn: 'challanCounter',       fallbackPrefix: 'DC'  },
  // Phase 1 vouchers. No documents, no legacy counter: they start at 1.
  { type: 'JOURNAL',        table: null, numberColumn: null, prefixColumn: null, counterColumn: null, fallbackPrefix: 'JV' },
  { type: 'CONTRA',         table: null, numberColumn: null, prefixColumn: null, counterColumn: null, fallbackPrefix: 'CV' },
  { type: 'RECEIPT',        table: null, numberColumn: null, prefixColumn: null, counterColumn: null, fallbackPrefix: 'RV' },
  { type: 'PAYMENT',        table: null, numberColumn: null, prefixColumn: null, counterColumn: null, fallbackPrefix: 'PV' },
];

/** Columns that exist, so this runs against a schema missing some of them. */
async function existingColumns(table) {
  const rows = await prisma.$queryRawUnsafe(
    `SELECT column_name FROM information_schema.columns WHERE table_name = $1`,
    table,
  );
  return new Set(rows.map((r) => r.column_name));
}

/** The highest counter actually used in the document table, by parsing numbers. */
async function highestUsed(table, numberColumn, tenantId) {
  if (!table || !numberColumn) return 0;

  // The trailing digit run is the counter, whatever the prefix or separator.
  const rows = await prisma.$queryRawUnsafe(
    `SELECT COALESCE(MAX(
       NULLIF(regexp_replace("${numberColumn}", '^.*?(\\d+)$', '\\1'), "${numberColumn}")::bigint
     ), 0) AS max_counter
     FROM "${table}"
     WHERE "tenantId" = $1`,
    tenantId,
  );

  return Number(rows[0]?.max_counter ?? 0);
}

async function rowCount(table, tenantId) {
  if (!table) return 0;
  const rows = await prisma.$queryRawUnsafe(
    `SELECT COUNT(*)::int AS n FROM "${table}" WHERE "tenantId" = $1`,
    tenantId,
  );
  return Number(rows[0]?.n ?? 0);
}

(async () => {
  console.log(
    APPLY
      ? '*** APPLY MODE: writing number_series rows ***'
      : 'Dry run. No writes. Pass --apply to write.',
  );

  const seriesColumns = await existingColumns('number_series');
  if (seriesColumns.size === 0) {
    console.error(
      'number_series does not exist. Run the migrations first:\n' +
        '  pnpm --filter @billnova/database exec prisma migrate deploy',
    );
    process.exitCode = 2;
    return;
  }

  const tenantColumns = await existingColumns('tenants');

  const tenants = await prisma.$queryRawUnsafe(
    ONLY_TENANT
      ? `SELECT * FROM "tenants" WHERE id = $1`
      : `SELECT * FROM "tenants" ORDER BY "createdAt" ASC`,
    ...(ONLY_TENANT ? [ONLY_TENANT] : []),
  );

  if (tenants.length === 0) {
    console.error(ONLY_TENANT ? `No tenant ${ONLY_TENANT}.` : 'No tenants.');
    process.exitCode = 2;
    return;
  }

  console.log(`${tenants.length} tenant(s).\n`);

  let created = 0;
  let skipped = 0;
  const conflicts = [];

  for (const tenant of tenants) {
    const existing = await prisma.$queryRawUnsafe(
      `SELECT "documentType", "prefix", "nextNumber" FROM "number_series"
       WHERE "tenantId" = $1 AND "deletedAt" IS NULL`,
      tenant.id,
    );
    const have = new Map(existing.map((r) => [r.documentType, r]));

    const lines = [];

    for (const s of SERIES) {
      if (have.has(s.type)) {
        const row = have.get(s.type);
        lines.push(
          `    ${s.type.padEnd(15)} already seeded as ${row.prefix} @ ${row.nextNumber} — left alone`,
        );
        skipped += 1;
        continue;
      }

      const prefix =
        (s.prefixColumn && tenantColumns.has(s.prefixColumn)
          ? tenant[s.prefixColumn]
          : null) || s.fallbackPrefix;

      const counter =
        s.counterColumn && tenantColumns.has(s.counterColumn)
          ? Number(tenant[s.counterColumn] || 0)
          : 0;

      const used = await highestUsed(s.table, s.numberColumn, tenant.id);
      const rows = await rowCount(s.table, tenant.id);
      const nextNumber = Math.max(counter, used, rows) + 1;

      if (used > counter) {
        // Worth saying out loud: the counter was behind the data, and seeding
        // from it alone would have reissued a number that already exists.
        conflicts.push(
          `${tenant.name || tenant.id} / ${s.type}: counter ${counter} < highest number in use ${used}`,
        );
      }

      lines.push(
        `    ${s.type.padEnd(15)} ${prefix.padEnd(5)} nextNumber=${String(nextNumber).padEnd(6)}` +
          ` (counter=${counter}, highest used=${used}, rows=${rows})`,
      );

      if (APPLY) {
        await prisma.$executeRawUnsafe(
          `INSERT INTO "number_series"
             ("id", "tenantId", "documentType", "prefix", "separator", "padding",
              "nextNumber", "fiscalYearId", "resetAnnually", "createdAt", "updatedAt")
           VALUES (gen_random_uuid()::text, $1, $2, $3, '-', 5, $4, NULL, false,
                   CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
           ON CONFLICT DO NOTHING`,
          tenant.id,
          s.type,
          prefix,
          nextNumber,
        );
      }

      created += 1;
    }

    console.log(`  ${tenant.name || '(unnamed)'} [${tenant.id}]`);
    console.log(lines.join('\n'));
    console.log('');
  }

  if (conflicts.length) {
    console.log('Counters that were behind the data (seeded from the data instead):');
    for (const c of conflicts) console.log(`  - ${c}`);
    console.log('');
  }

  console.log(
    `${APPLY ? 'Created' : 'Would create'} ${created} series row(s); ` +
      `${skipped} already present.`,
  );

  if (!APPLY && created > 0) {
    console.log('\nRe-run with --apply to write them.');
  }
})()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
