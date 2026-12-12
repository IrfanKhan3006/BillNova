#!/usr/bin/env node
/**
 * Adds chart-of-accounts groups and ledgers that the default chart has gained
 * since a tenant was seeded.
 *
 * WHY THIS SCRIPT HAS TO EXIST
 * `ChartOfAccountsService.seed` was written to be additive -- it inserts only
 * the codes a tenant is missing and leaves every existing row exactly as the
 * tenant edited it -- and its own comment says that re-seeding is how the
 * chart gains ledgers over time. But the only caller is `ensureSeeded`, which
 * returns early when the tenant already has any ledger at all. So the additive
 * path was real and nothing ever took it: a tenant seeded last week would
 * never see a head added this week.
 *
 * Phase 3 made that gap matter. It adds 23 operating expense heads, and before
 * it exactly one of twenty seeded ledgers sat in an expense group. Without
 * this script those heads would reach new tenants only, and every existing
 * tenant would open the expense form to an empty dropdown.
 *
 * WHY NOT JUST RE-SEED ON EVERY POSTING
 * `ensureSeeded` runs inside the document write path. Making it re-seed every
 * time would put two reads and two writes into every invoice save to discover,
 * almost always, that there is nothing to add. The short-circuit is correct on
 * the hot path; the catching-up belongs here, run deliberately.
 *
 * WHAT IT WILL NOT DO
 * Rename, regroup, delete or deactivate anything. It only inserts missing
 * codes. A tenant who renamed "Rent" to "Shop Rent" keeps their name, because
 * the row is matched on `code` and is therefore already present. A tenant who
 * deliberately deleted a head will have it return -- there is no "I do not
 * want this" marker to respect, and inventing one from an absence would be a
 * guess. Deactivating is the supported way to hide a head, and that is
 * preserved.
 *
 * It touches no balance, no journal row and no document.
 *
 * USAGE
 *   node scripts/reseed-chart-of-accounts.cjs           # dry run
 *   node scripts/reseed-chart-of-accounts.cjs --apply   # write
 *
 * Always through scripts/db-target.sh, so the target database is explicit.
 */

const { PrismaClient } = require('@prisma/client');
const path = require('path');

const APPLY = process.argv.includes('--apply');

const ENGINE_DIST = path.join(
  __dirname, '..', 'packages', 'billing-engine', 'dist', 'index.js',
);

let chart;
try {
  ({ DEFAULT_CHART_OF_ACCOUNTS: chart } = require(ENGINE_DIST));
} catch (e) {
  console.error(
    `Could not load the billing engine from ${ENGINE_DIST}.\n` +
    `Build it first:  cd packages/billing-engine && npm run build`,
  );
  process.exit(1);
}

const prisma = new PrismaClient();

async function main() {
  console.log(APPLY ? 'APPLYING\n' : 'DRY RUN — nothing will be written\n');
  console.log(
    `Default chart: ${chart.groups.length} groups, ${chart.ledgers.length} ledgers\n`,
  );

  // Only tenants that already have a chart. One with none is not behind; it
  // will be seeded in full by `ensureSeeded` the first time it bills, and
  // seeding it here would hand a chart to a tenant that may never trade.
  const tenants = await prisma.tenant.findMany({
    select: { id: true, name: true, _count: { select: { ledgers: true } } },
    orderBy: { name: 'asc' },
  });

  const seeded = tenants.filter((t) => t._count.ledgers > 0);
  const unseeded = tenants.length - seeded.length;

  console.log(
    `${tenants.length} tenants; ${seeded.length} have a chart, ` +
    `${unseeded} have none (left alone — they seed on first use)\n`,
  );

  let tenantsChanged = 0;
  let groupsTotal = 0;
  let ledgersTotal = 0;

  for (const t of seeded) {
    const [groups, ledgers] = await Promise.all([
      prisma.ledgerGroup.findMany({
        where: { tenantId: t.id }, select: { code: true },
      }),
      prisma.ledger.findMany({
        where: { tenantId: t.id }, select: { code: true },
      }),
    ]);

    const haveGroups = new Set(groups.map((g) => g.code));
    const haveLedgers = new Set(ledgers.map((l) => l.code));

    const missingGroups = chart.groups.filter((g) => !haveGroups.has(g.code));
    const missingLedgers = chart.ledgers.filter((l) => !haveLedgers.has(l.code));

    if (missingGroups.length === 0 && missingLedgers.length === 0) continue;

    tenantsChanged += 1;
    groupsTotal += missingGroups.length;
    ledgersTotal += missingLedgers.length;

    console.log(`${t.name} (${t.id})`);
    if (missingGroups.length) {
      console.log(`  + ${missingGroups.length} groups: ` +
        missingGroups.map((g) => g.code).join(', '));
    }
    if (missingLedgers.length) {
      console.log(`  + ${missingLedgers.length} ledgers: ` +
        missingLedgers.map((l) => l.code).join(', '));
    }

    if (!APPLY) continue;

    // Groups parents-first, so a child's parentId resolves. Levels cannot be
    // collapsed; the groups within one level can.
    const idByCode = new Map(
      (await prisma.ledgerGroup.findMany({
        where: { tenantId: t.id }, select: { id: true, code: true },
      })).map((g) => [g.code, g.id]),
    );

    let remaining = [...missingGroups];
    while (remaining.length) {
      const placeable = remaining.filter(
        (g) => g.parent === null || idByCode.has(g.parent),
      );
      if (placeable.length === 0) {
        throw new Error(
          `${t.name}: groups whose parents cannot be resolved: ` +
          remaining.map((g) => g.code).join(', '),
        );
      }
      await prisma.ledgerGroup.createMany({
        data: placeable.map((g) => ({
          tenantId: t.id,
          code: g.code,
          name: g.name,
          nature: g.nature,
          parentId: g.parent ? idByCode.get(g.parent) : null,
          isReserved: Boolean(g.reserved),
          sortOrder: chart.groups.indexOf(g),
        })),
        skipDuplicates: true,
      });
      for (const row of await prisma.ledgerGroup.findMany({
        where: { tenantId: t.id, code: { in: placeable.map((g) => g.code) } },
        select: { id: true, code: true },
      })) idByCode.set(row.code, row.id);

      remaining = remaining.filter((g) => !idByCode.has(g.code));
    }

    // A ledger naming a group the tenant does not have, even after the groups
    // above, is reported and skipped rather than dropped into a wrong group.
    const placeableLedgers = [];
    for (const l of missingLedgers) {
      if (idByCode.has(l.group)) placeableLedgers.push(l);
      else console.log(`  ! ${l.code} names group ${l.group}, absent — skipped`);
    }

    if (placeableLedgers.length) {
      await prisma.ledger.createMany({
        data: placeableLedgers.map((l) => ({
          tenantId: t.id,
          code: l.code,
          name: l.name,
          groupId: idByCode.get(l.group),
          nature: l.nature,
          isPartyLedger: Boolean(l.isPartyLedger),
          isReserved: Boolean(l.reserved),
          sortOrder: chart.ledgers.indexOf(l),
        })),
        skipDuplicates: true,
      });
    }
  }

  console.log();
  if (tenantsChanged === 0) {
    console.log('Every seeded tenant already has the full default chart.');
  } else {
    console.log(
      `${APPLY ? 'Added' : 'Would add'} ${groupsTotal} groups and ` +
      `${ledgersTotal} ledgers across ${tenantsChanged} tenants.`,
    );
    if (!APPLY) console.log('Re-run with --apply to write.');
  }
}

main()
  .catch((e) => { console.error('FAILED:', e.message); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
