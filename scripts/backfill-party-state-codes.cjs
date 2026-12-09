#!/usr/bin/env node
/**
 * Fills `stateCode` on customers and vendors that have a GSTIN, by reading the
 * state out of the GSTIN.
 *
 * WHY THIS EXISTS
 * `Customer.stateCode` has existed since the F2 migration and nothing ever
 * wrote to it: 0 of 49 live customers had one. The place of supply is what
 * decides CGST+SGST against IGST, so with the column empty Phase 0's split
 * records `basis: 'UNKNOWN'` -- 182 of 252 backfilled documents. A GSTR-1
 * generator must refuse those rows rather than file them wrongly, so an empty
 * column is not a cosmetic gap, it is the thing blocking the whole phase.
 *
 * WHAT IT WILL AND WILL NOT DO
 * It fills a state code **only** from a GSTIN, where the code is the first two
 * characters by construction and cannot be a guess. It does not read addresses
 * and it does not infer anything from the tenant's own state. A wrong place of
 * supply is materially worse than a missing one: missing, the return refuses
 * the row and someone fixes it; wrong, the return files, and the customer's
 * GSTR-2B reconciliation surfaces it months later.
 *
 * So a party with no GSTIN is reported and left alone. That is the expected
 * outcome for most of them -- a walk-in retail customer has no GSTIN and needs
 * no state code until someone asks where the goods went.
 *
 * IT DOES NOT TOUCH DOCUMENTS
 * Only `customers.stateCode` and `vendors.stateCode`. No document's stored
 * tax split is recomputed, so no customer-facing figure moves. Re-splitting
 * historic documents against newly-known state codes is a separate decision
 * with a separate script, because it changes CGST/SGST into IGST on documents
 * that have already been given to customers.
 *
 * USAGE
 *   node scripts/backfill-party-state-codes.cjs              # dry run
 *   node scripts/backfill-party-state-codes.cjs --apply       # write
 *
 * Always via scripts/db-target.sh so the target database is explicit:
 *   ./scripts/db-target.sh dev -- node scripts/backfill-party-state-codes.cjs
 */

const { PrismaClient } = require('@prisma/client');
const path = require('path');

const APPLY = process.argv.includes('--apply');

const ENGINE_DIST = path.join(
  __dirname,
  '..',
  'packages',
  'billing-engine',
  'dist',
  'index.js',
);

let engine;
try {
  engine = require(ENGINE_DIST);
} catch (err) {
  console.error(
    `Could not load the billing engine from ${ENGINE_DIST}.\n` +
      'Build it first:  npm run build -w @billnova/billing-engine\n',
  );
  console.error(err.message);
  process.exit(1);
}

const { checkGstin, describeStateCode } = engine;

const prisma = new PrismaClient();

async function run() {
  console.log('');
  console.log(
    APPLY
      ? '*** APPLY MODE: writing state codes ***'
      : 'Dry run. Nothing is written. Re-run with --apply to write.',
  );
  console.log('');

  const tables = [
    { label: 'customers', model: prisma.customer },
    { label: 'vendors', model: prisma.vendor },
  ];

  let grandFilled = 0;
  let grandNoGstin = 0;
  let grandBadGstin = 0;
  let grandConflict = 0;
  let grandAlready = 0;

  for (const { label, model } of tables) {
    const parties = await model.findMany({
      where: { deletedAt: null },
      select: { id: true, name: true, gstin: true, stateCode: true, tenantId: true },
      orderBy: { name: 'asc' },
    });

    let filled = 0;
    let noGstin = 0;
    let badGstin = 0;
    let conflict = 0;
    let already = 0;

    for (const party of parties) {
      const check = checkGstin(party.gstin);

      if (!party.gstin || party.gstin.trim() === '') {
        noGstin += 1;
        continue;
      }

      if (!check.valid) {
        // Reported, never corrected. A GSTIN that does not parse is a data
        // entry problem for a human who knows the party, not something a
        // script should rewrite.
        badGstin += 1;
        console.log(
          `  ! ${label}: "${party.name}" has an unparseable GSTIN ` +
            `"${party.gstin}" (${check.reason}) — left alone`,
        );
        continue;
      }

      if (party.stateCode && party.stateCode.trim() !== '') {
        if (party.stateCode.trim().padStart(2, '0') !== check.stateCode) {
          // The stored code and the GSTIN disagree. This is the one case worth
          // stopping a human on: it is either a genuine place of supply that
          // differs from the registration state, which is legitimate, or a
          // wrong code from the old `gstin.slice(0, 2)` derivation. A script
          // cannot tell which, so it reports and changes nothing.
          conflict += 1;
          console.log(
            `  ? ${label}: "${party.name}" stored ${describeStateCode(party.stateCode)} ` +
              `but its GSTIN says ${describeStateCode(check.stateCode)} — left alone, needs a human`,
          );
        } else {
          already += 1;
        }
        continue;
      }

      if (APPLY) {
        await model.update({
          where: { id: party.id },
          data: { stateCode: check.stateCode },
        });
      }
      filled += 1;
      console.log(
        `  ${APPLY ? '+' : '·'} ${label}: "${party.name}" → ${describeStateCode(check.stateCode)}`,
      );
    }

    console.log('');
    console.log(
      `  ${label}: ${parties.length} total; ` +
        `${APPLY ? 'filled' : 'would fill'} ${filled}; ` +
        `${already} already correct; ${noGstin} have no GSTIN; ` +
        `${badGstin} unparseable; ${conflict} conflicting`,
    );
    console.log('');

    grandFilled += filled;
    grandNoGstin += noGstin;
    grandBadGstin += badGstin;
    grandConflict += conflict;
    grandAlready += already;
  }

  console.log('─'.repeat(60));
  console.log(
    `${APPLY ? 'Filled' : 'Would fill'} ${grandFilled} state code(s). ` +
      `${grandAlready} already correct, ${grandNoGstin} without a GSTIN, ` +
      `${grandBadGstin} unparseable, ${grandConflict} conflicting.`,
  );

  if (grandNoGstin > 0) {
    console.log('');
    console.log(
      `${grandNoGstin} part${grandNoGstin === 1 ? 'y has' : 'ies have'} no GSTIN, so no state ` +
        'code can be derived. That is expected for retail customers. Those\n' +
        'documents stay basis UNKNOWN until someone records where the supply\n' +
        'went, and a GSTR-1 generator must refuse them rather than guess.',
    );
  }

  if (grandConflict > 0) {
    console.log('');
    console.log(
      `${grandConflict} part${grandConflict === 1 ? 'y' : 'ies'} store a state code that ` +
        'disagrees with their GSTIN. Nothing was changed. Each needs a\n' +
        'human: a differing place of supply is legitimate, and so is a wrong\n' +
        'code left by the old unvalidated derivation.',
    );
  }

  if (!APPLY && grandFilled > 0) {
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
