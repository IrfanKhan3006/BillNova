#!/usr/bin/env node
/**
 * Fills `uqc` on document lines that have none, deriving it from the
 * product's unit.
 *
 * WHY
 * The HSN summary of a GSTR-1 reports quantity by UQC, so a line with no UQC
 * cannot appear in it. Measured on 9 Dec 2026: 171 of 174 invoice lines had
 * none, because the column was added by the F2 migration and only newly
 * written lines filled it. Those are historic documents of real tenants, and a
 * return for a past period needs them.
 *
 * It also **corrects** a wrong UQC, which is the less obvious half. Before
 * `toUqc` existed the write path passed `Product.unit` through unchanged, so
 * every kilogram line carries "KG" where the statutory code is "KGS". A
 * document written last week is as wrong as one from before the column
 * existed, and a return built off either is rejected -- so a line whose stored
 * UQC is not a statutory code is rewritten, and one that already is a
 * statutory code is left alone even if the product's unit now says otherwise
 * (the line records what was sold at the time; the product may have been
 * edited since).
 *
 * WHAT IT WILL NOT DO
 * Guess. A unit `toUqc` does not recognise is reported and the line is left
 * empty, because a wrong UQC is filed and mismatches at the buyer's end months
 * later, while a missing one makes the generator refuse the row. It never
 * writes "OTH": that passes portal validation while saying nothing true.
 *
 * It touches no money column and no quantity. Only `uqc`.
 *
 * USAGE
 *   node scripts/backfill-uqc.cjs           # dry run
 *   node scripts/backfill-uqc.cjs --apply   # write
 *
 * Always through scripts/db-target.sh, so the target database is explicit.
 */

const { PrismaClient } = require('@prisma/client');
const path = require('path');

const APPLY = process.argv.includes('--apply');

const ENGINE_DIST = path.join(
  __dirname, '..', 'packages', 'billing-engine', 'dist', 'index.js',
);

let engine;
try {
  engine = require(ENGINE_DIST);
} catch (err) {
  console.error(
    `Could not load the billing engine from ${ENGINE_DIST}.\n` +
      'Build it first:  cd packages/billing-engine && npm run build\n',
  );
  console.error(err.message);
  process.exit(1);
}

const { toUqc, isUqc } = engine;

const prisma = new PrismaClient();

/**
 * Every line table that carries a uqc. All eight are listed because a GSTR-1
 * reports credit and debit notes too, and an amendment table reads the
 * document it amends.
 */
const LINE_TABLES = [
  { label: 'invoice_items', model: () => prisma.invoiceItem },
  { label: 'purchase_invoice_items', model: () => prisma.purchaseInvoiceItem },
  { label: 'credit_note_items', model: () => prisma.creditNoteItem },
  { label: 'debit_note_items', model: () => prisma.debitNoteItem },
  { label: 'quotation_items', model: () => prisma.quotationItem },
  { label: 'sales_order_items', model: () => prisma.salesOrderItem },
  { label: 'purchase_order_items', model: () => prisma.purchaseOrderItem },
  { label: 'delivery_challan_items', model: () => prisma.deliveryChallanItem },
];

async function run() {
  console.log('');
  console.log(
    APPLY
      ? '*** APPLY MODE: writing UQCs ***'
      : 'Dry run. Nothing is written. Re-run with --apply to write.',
  );
  console.log('');

  let grandFilled = 0;
  let grandCorrected = 0;
  let grandAlready = 0;
  let grandNoUnit = 0;
  let grandUnmapped = 0;
  const unmappedUnits = new Map();

  for (const table of LINE_TABLES) {
    let model;
    try {
      model = table.model();
      if (!model) throw new Error('no such model');
    } catch {
      console.log(`  (skipping ${table.label}: not in this schema)`);
      continue;
    }

    let lines;
    try {
      lines = await model.findMany({
        select: {
          id: true,
          uqc: true,
          product: { select: { unit: true, name: true } },
        },
      });
    } catch (err) {
      console.log(`  (skipping ${table.label}: ${err.message.split('\n')[0]})`);
      continue;
    }

    let filled = 0;
    let corrected = 0;
    let already = 0;
    let noUnit = 0;
    let unmapped = 0;

    for (const line of lines) {
      const stored = line.uqc ? String(line.uqc).trim() : '';

      // A stored statutory code is the line's own record of what was sold.
      // Leave it, even if the product has since been edited.
      if (stored !== '' && isUqc(stored)) {
        already += 1;
        continue;
      }

      const unit = line.product?.unit ?? null;
      const derived = toUqc(stored !== '' ? stored : unit) ?? toUqc(unit);

      if (!derived) {
        if (!unit && stored === '') {
          // No product (a free-text line) and nothing stored: nothing to
          // derive from at all.
          noUnit += 1;
        } else {
          unmapped += 1;
          const key = stored !== '' ? stored : unit;
          unmappedUnits.set(key, (unmappedUnits.get(key) ?? 0) + 1);
        }
        continue;
      }

      if (APPLY) {
        await model.update({ where: { id: line.id }, data: { uqc: derived } });
      }

      if (stored === '') filled += 1;
      else corrected += 1;
    }

    const touched = filled + corrected;
    if (lines.length > 0) {
      console.log(
        `  ${table.label}: ${lines.length} line(s); ` +
          `${APPLY ? 'filled' : 'would fill'} ${filled}; ` +
          `${APPLY ? 'corrected' : 'would correct'} ${corrected}; ` +
          `${already} already statutory; ${noUnit} with nothing to derive from; ` +
          `${unmapped} unmapped`,
      );
    }

    grandFilled += filled;
    grandCorrected += corrected;
    grandAlready += already;
    grandNoUnit += noUnit;
    grandUnmapped += unmapped;
    void touched;
  }

  console.log('');
  console.log('─'.repeat(60));
  console.log(
    `${APPLY ? 'Filled' : 'Would fill'} ${grandFilled} and ` +
      `${APPLY ? 'corrected' : 'would correct'} ${grandCorrected} UQC(s). ` +
      `${grandAlready} already statutory, ${grandNoUnit} with nothing to ` +
      `derive from, ${grandUnmapped} unmapped.`,
  );

  if (unmappedUnits.size > 0) {
    console.log('');
    console.log('Units nothing could be derived from, and their line counts:');
    for (const [unit, count] of [...unmappedUnits].sort((a, b) => b[1] - a[1])) {
      console.log(`  "${unit}"  ×${count}`);
    }
    console.log('');
    console.log(
      'These are left empty on purpose. Each needs a decision about which\n' +
        'statutory code it is, added to the alias table in\n' +
        'packages/billing-engine/src/uqc.ts, and this script re-run. Filing\n' +
        'them as OTH would pass portal validation while telling the portal\n' +
        'nothing true.',
    );
  }

  if (!APPLY && grandFilled + grandCorrected > 0) {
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
