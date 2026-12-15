#!/usr/bin/env node
/**
 * Writes the OPENING stock movement every tenant is missing.
 *
 * WHY THIS EXISTS
 *
 * `Product.stock` carried stock history from before the movement ledger
 * existed. F3 made movements the source of truth but never wrote a baseline,
 * and nothing ever called `StockService.seedOpeningBalances`. The result is
 * that every valuation, lot and expiry report sees only what has traded since
 * F3 shipped, and reports a drift against the counter for everything else.
 *
 * The opening quantity is `cached - sum(movements)`: what the counter holds
 * that the ledger cannot explain. Seeding the counter itself would double
 * count everything traded since F3.
 *
 * Dry run by default. --apply to write.
 */
const { PrismaClient } = require('@prisma/client');

const apply = process.argv.includes('--apply');
const prisma = new PrismaClient();

(async () => {
  const tenants = await prisma.tenant.findMany({
    select: { id: true, name: true },
    orderBy: { name: "asc" },
  });

  let totalSeeded = 0;
  let totalTenants = 0;
  let totalNegative = 0;

  for (const tenant of tenants) {
    const products = await prisma.product.findMany({
      where: { tenantId: tenant.id, deletedAt: null, isService: false },
      select: { id: true, name: true, stock: true, purchasePrice: true },
    });
    if (products.length === 0) continue;

    const seededAlready = new Set(
      (
        await prisma.stockMovement.findMany({
          where: { tenantId: tenant.id, type: 'OPENING' },
          select: { productId: true },
        })
      ).map((m) => m.productId),
    );

    const sums = await prisma.stockMovement.groupBy({
      by: ['productId'],
      where: { tenantId: tenant.id, productId: { in: products.map((p) => p.id) } },
      _sum: { quantity: true },
    });
    const ledger = new Map(sums.map((s) => [s.productId, Number(s._sum.quantity ?? 0)]));

    const rows = [];
    const negatives = [];
    for (const p of products) {
      if (seededAlready.has(p.id)) continue;
      const gap = Number(p.stock) - (ledger.get(p.id) ?? 0);
      if (gap === 0) continue;
      // A NEGATIVE GAP IS NOT AN OPENING BALANCE.
      //
      // It means the counter was decremented by sales for something that was
      // never received -- almost always a service left marked as a stockable
      // product. Writing "opening -1" would state that the business began
      // owing one unit of a website, which is false, and it would be stated
      // in the one table that is append-only and never corrected.
      //
      // So these are reported and left alone. They need a decision -- mark it
      // a service, or record the purchases that were missed -- and that
      // decision is the owner's, not this script's.
      if (gap < 0) {
        negatives.push({ product: p, gap });
        continue;
      }
      rows.push({ product: p, gap });
    }

    if (rows.length === 0 && negatives.length === 0) continue;

    totalTenants += 1;
    console.log(`${tenant.name} (${tenant.id})`);
    for (const { product, gap } of rows) {
      console.log(
        `  + ${product.name}: opening ${gap} @ ${Number(product.purchasePrice ?? 0)}`,
      );
    }
    for (const { product, gap } of negatives) {
      totalNegative += 1;
      console.log(
        `  ! ${product.name}: counter is ${gap} below the ledger — sold but ` +
          `never received. Left alone; likely a service marked stockable.`,
      );
    }

    if (rows.length === 0) continue;

    if (apply) {
      await prisma.stockMovement.createMany({
        data: rows.map(({ product, gap }) => ({
          tenantId: tenant.id,
          productId: product.id,
          quantity: gap,
          rate: Math.abs(Number(product.purchasePrice ?? 0)),
          type: 'OPENING',
          sourceType: 'OPENING_BALANCE',
          sourceId: product.id,
          // Dated well before any document, so as-on-date stock for any real
          // period includes the opening balance rather than excluding it.
          date: new Date('2000-01-01T00:00:00.000Z'),
          narration: 'Opening stock, from the pre-ledger counter',
        })),
      });
    }

    totalSeeded += rows.length;
  }

  console.log(
    apply
      ? `\nSeeded ${totalSeeded} opening movements across ${totalTenants} tenants.`
      : `\nWould seed ${totalSeeded} opening movements across ${totalTenants} tenants.\nRe-run with --apply to write.`,
  );

  if (totalNegative > 0) {
    console.log(
      `\n${totalNegative} product(s) marked ! above have a counter below their ` +
        `ledger: they were sold without ever being received. No opening ` +
        `balance can be written for them, because they never had one. Either ` +
        `mark them as services or record the missing purchases.`,
    );
  }

  await prisma.$disconnect();
})().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
