#!/usr/bin/env node
/**
 * Fills `placeOfSupplyBasis` on documents written before the column existed.
 *
 * WHY THIS IS NOT A DEFAULT IN THE MIGRATION
 * The migration defaults every existing row to 'UNKNOWN', which is honest but
 * wrong for most of them: a document with a real place of supply *did* have
 * its basis determined on write, the write path simply discarded the answer. A
 * migration default of 'STATES_MATCH' would have been tidier and would have
 * asserted that somebody determined the place of supply on 182 documents where
 * nobody did. So the migration says UNKNOWN and this script works out which of
 * those are repairable.
 *
 * THE DERIVATION IS EXACT, NOT A GUESS
 * `resolveSupplyPlace` returns a null place of supply precisely when it could
 * not determine one. So:
 *     isExport                     -> EXPORT
 *     placeOfSupply is null        -> UNKNOWN   (genuinely undetermined)
 *     placeOfSupply = supplier's   -> STATES_MATCH
 *     placeOfSupply <> supplier's  -> STATES_DIFFER
 *
 * and the stored `isInterState` is cross-checked against the third and fourth.
 * Where they disagree the row is REPORTED AND LEFT ALONE: a mismatch means the
 * document's stored tax heads were computed from one answer and its state
 * codes say another, which is a real defect needing a human, not something to
 * paper over by writing whichever value this script prefers.
 *
 * WHAT IT WILL NOT DO
 * Touch a tax head, a total, a place of supply or isInterState. It writes one
 * string column. No customer-facing figure can move, which is what makes it
 * safe to run on production without a CA in the room.
 *
 * USAGE
 *   node scripts/backfill-place-of-supply-basis.cjs           # dry run
 *   node scripts/backfill-place-of-supply-basis.cjs --apply
 */

const { PrismaClient } = require('@prisma/client');

const APPLY = process.argv.includes('--apply');
const prisma = new PrismaClient();

/**
 * Sales documents take the tenant's state as the supplier's. Purchase
 * documents are the other way round -- the place of supply is ours and the
 * supplier is the other party -- so they are compared against the vendor's
 * state, exactly as purchases.service.ts derives it.
 */
const TABLES = [
  { label: 'invoices', model: () => prisma.invoice, side: 'SALE' },
  { label: 'credit_notes', model: () => prisma.creditNote, side: 'SALE' },
  { label: 'quotations', model: () => prisma.quotation, side: 'SALE' },
  { label: 'sales_orders', model: () => prisma.salesOrder, side: 'SALE' },
  { label: 'delivery_challans', model: () => prisma.deliveryChallan, side: 'SALE' },
  { label: 'purchase_invoices', model: () => prisma.purchaseInvoice, side: 'PURCHASE' },
  { label: 'debit_notes', model: () => prisma.debitNote, side: 'PURCHASE' },
  { label: 'purchase_orders', model: () => prisma.purchaseOrder, side: 'PURCHASE' },
];

function pad(code) {
  if (!code) return null;
  const t = String(code).trim();
  return /^\d{1,2}$/.test(t) ? t.padStart(2, '0') : null;
}

async function run() {
  console.log('');
  console.log(
    APPLY
      ? '*** APPLY MODE: writing placeOfSupplyBasis ***'
      : 'Dry run. Nothing is written. Re-run with --apply to write.',
  );
  console.log('');

  const tenants = await prisma.tenant.findMany({
    select: { id: true, slug: true, stateCode: true },
  });
  const tenantState = new Map(tenants.map((t) => [t.id, pad(t.stateCode)]));

  let grand = { export: 0, match: 0, differ: 0, unknown: 0, conflict: 0, already: 0 };

  for (const table of TABLES) {
    let model;
    try {
      model = table.model();
      if (!model) throw new Error('absent');
    } catch {
      console.log(`  (skipping ${table.label}: not in this schema)`);
      continue;
    }

    let rows;
    try {
      rows = await model.findMany({
        select: {
          id: true,
          tenantId: true,
          placeOfSupply: true,
          placeOfSupplyBasis: true,
          isInterState: true,
          isExport: true,
        },
      });
    } catch (err) {
      console.log(`  (skipping ${table.label}: ${err.message.split('\n')[0]})`);
      continue;
    }

    const counts = { export: 0, match: 0, differ: 0, unknown: 0, conflict: 0, already: 0 };

    for (const row of rows) {
      // A determination already recorded is never second-guessed.
      if (row.placeOfSupplyBasis && row.placeOfSupplyBasis !== 'UNKNOWN') {
        counts.already += 1;
        continue;
      }

      let basis;
      if (row.isExport) {
        basis = 'EXPORT';
        counts.export += 1;
      } else if (!row.placeOfSupply) {
        // Genuinely undetermined. Already UNKNOWN; nothing to write.
        counts.unknown += 1;
        continue;
      } else {
        const ours = tenantState.get(row.tenantId) ?? null;
        const theirs = pad(row.placeOfSupply);

        if (!ours) {
          // The tenant has no state code, so "same state" is unanswerable even
          // though the document names a place of supply.
          counts.unknown += 1;
          continue;
        }

        const differs = ours !== theirs;
        if (differs !== Boolean(row.isInterState)) {
          // The stored heads and the state codes disagree. Reported, not fixed.
          counts.conflict += 1;
          console.log(
            `  ? ${table.label}/${row.id}: states say ${
              differs ? 'inter' : 'intra'
            }-state but isInterState is ${row.isInterState} — left alone`,
          );
          continue;
        }

        basis = differs ? 'STATES_DIFFER' : 'STATES_MATCH';
        if (differs) counts.differ += 1;
        else counts.match += 1;
      }

      if (APPLY) {
        await model.update({
          where: { id: row.id },
          data: { placeOfSupplyBasis: basis },
        });
      }
    }

    const written = counts.export + counts.match + counts.differ;
    if (rows.length > 0) {
      console.log(
        `  ${table.label}: ${rows.length} row(s); ` +
          `${APPLY ? 'wrote' : 'would write'} ${written} ` +
          `(match ${counts.match}, differ ${counts.differ}, export ${counts.export}); ` +
          `${counts.unknown} genuinely undetermined; ${counts.already} already set; ` +
          `${counts.conflict} conflicting`,
      );
    }

    for (const k of Object.keys(grand)) grand[k] += counts[k];
  }

  console.log('');
  console.log('─'.repeat(60));
  console.log(
    `${APPLY ? 'Wrote' : 'Would write'} ${grand.export + grand.match + grand.differ} basis value(s): ` +
      `${grand.match} intra-state, ${grand.differ} inter-state, ${grand.export} export.`,
  );
  console.log(
    `${grand.unknown} document(s) stay UNKNOWN and a return must refuse them. ` +
      `${grand.already} already determined. ${grand.conflict} conflicting.`,
  );

  if (grand.unknown > 0) {
    console.log('');
    console.log(
      'The UNKNOWN rows are not a bug in this script. They have no place of\n' +
        'supply recorded, or belong to a tenant with no state code of their\n' +
        'own, so whether the supply was intra- or inter-state is genuinely not\n' +
        'knowable from the data. Filling them in would be inventing a figure\n' +
        'for a tax return.',
    );
  }

  if (grand.conflict > 0) {
    console.log('');
    console.log(
      `${grand.conflict} document(s) have stored tax heads that disagree with\n` +
        'their own state codes. Nothing was written for them. Each needs a\n' +
        'human: the heads were charged to a customer and cannot be silently\n' +
        'reclassified.',
    );
  }

  if (!APPLY && grand.export + grand.match + grand.differ > 0) {
    console.log('');
    console.log('Re-run with --apply to write.');
  }
  console.log('');
}

run()
  .catch((err) => {
    console.error('\nFAILED:', err.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
