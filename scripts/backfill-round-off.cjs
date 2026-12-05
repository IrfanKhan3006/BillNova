#!/usr/bin/env node
/**
 * Backfills `roundOff` on invoices and purchase invoices.
 *
 * Context: the invoice service used to round the grand total to the nearest
 * rupee while storing `subTotal` and `taxAmount` unrounded, so the difference
 * was lost and `totalAmount != subTotal + taxAmount` on affected rows.
 * See docs/ACCOUNTING_ROADMAP.md section 2.1.
 *
 * This script records that lost difference in the new `roundOff` column.
 * It does NOT change totalAmount, subTotal or taxAmount -- no customer-facing
 * figure moves, no invoice is restated. It only writes the reconciling value
 * so the document can be posted as a balanced voucher.
 *
 * Usage:
 *   node scripts/backfill-round-off.cjs            # dry run, reports only
 *   node scripts/backfill-round-off.cjs --apply    # writes roundOff
 *
 * Requires DATABASE_URL and a generated Prisma client. Take a verified
 * pg_dump before running with --apply.
 */
const { PrismaClient } = require('@prisma/client');

const APPLY = process.argv.includes('--apply');
const prisma = new PrismaClient();
const r2 = (v) => Math.round((Number(v) + Number.EPSILON) * 100) / 100;

const TARGETS = [
  { label: 'invoices', table: 'invoices', delegate: () => prisma.invoice },
  { label: 'purchase invoices', table: 'purchase_invoices', delegate: () => prisma.purchaseInvoice },
];

(async () => {
  console.log(APPLY ? '*** APPLY MODE: writing roundOff ***' : 'Dry run. No writes. Pass --apply to write.');

  let totalFixed = 0;

  for (const t of TARGETS) {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT id, "subTotal", "taxAmount", "totalAmount" FROM "${t.table}" WHERE "deletedAt" IS NULL`,
    );

    const mismatched = [];
    for (const row of rows) {
      const exact = r2(Number(row.subTotal) + Number(row.taxAmount));
      const roundOff = r2(Number(row.totalAmount) - exact);
      if (Math.abs(roundOff) > 0.004) mismatched.push({ id: row.id, roundOff });
    }

    console.log(`\n${t.label}: ${rows.length} live rows, ${mismatched.length} need roundOff`);

    for (const m of mismatched) {
      console.log(`  ${m.id} -> roundOff ${m.roundOff.toFixed(2)}`);
      if (APPLY) {
        await t.delegate().update({ where: { id: m.id }, data: { roundOff: m.roundOff } });
      }
    }
    totalFixed += mismatched.length;
  }

  // Verification pass: the invariant must now hold for every live row.
  if (APPLY) {
    console.log('\nVerifying...');
    let failures = 0;
    for (const t of TARGETS) {
      const bad = await prisma.$queryRawUnsafe(
        `SELECT COUNT(*)::bigint AS c FROM "${t.table}"
         WHERE "deletedAt" IS NULL
           AND ABS("totalAmount" - ("subTotal" + "taxAmount" + "roundOff")) > 0.004`,
      );
      const c = Number(bad[0].c);
      failures += c;
      console.log(`  ${t.label}: ${c === 0 ? 'OK, all rows reconcile' : `${c} rows STILL do not reconcile`}`);
    }
    process.exitCode = failures === 0 ? 0 : 1;
  }

  console.log(`\n${APPLY ? 'Wrote' : 'Would write'} roundOff on ${totalFixed} rows.`);
  await prisma.$disconnect();
})().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
