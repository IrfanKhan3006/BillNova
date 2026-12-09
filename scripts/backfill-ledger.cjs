#!/usr/bin/env node
/**
 * Replays every existing document through the posting engine, so the ledger
 * starts complete rather than from the day Phase 1 shipped.
 *
 * Roadmap section 4 calls for exactly this, and says why it is worth doing
 * beyond the data: "at this volume the backfill is minutes, and it doubles as
 * the engine's best test." Replaying 139 real invoices, 110 purchase bills and
 * 44 payments is a far harsher test of the rulebook than any fixture, because
 * real data carries the awkward cases -- a bill with no customer state, a
 * payment with no invoice, a cancelled note, a sub-paise tax split.
 *
 * WHAT IT WRITES
 * Only `ledger_groups`, `ledgers`, `vouchers`, `journal_entries` and
 * `journal_lines`. It does not touch a single document column: no invoice,
 * bill, note or payment is modified, and no customer-facing figure moves. If
 * the result is wrong the fix is to delete the ledger rows for that tenant and
 * run it again.
 *
 * WHAT IT SKIPS, AND WHY
 *   - DRAFT and VOID invoices        a draft is not a sale; a void never was
 *   - CANCELLED purchase bills       never an accounting event
 *   - DRAFT and CANCELLED notes      a draft note is a proposal
 *   - soft-deleted anything          out of every figure the tenant sees
 *   - quotations, orders, challans   commitments, not transactions
 *   - documents already posted       idempotent on
 *                                    (tenant, sourceType, sourceId, revision)
 *
 * It is safe to re-run. A document that already has an entry is left alone, so
 * running it twice changes nothing, and running it after a failure picks up
 * where it stopped.
 *
 * ORDER
 * Documents are replayed oldest-first across all types together, so the Day
 * Book reads chronologically and a General Ledger's running balance is
 * meaningful. Posting order does not affect any total -- debits and credits
 * commute -- but it affects how the history reads, and that is worth getting
 * right once.
 *
 * Usage:
 *   node scripts/backfill-ledger.cjs                  # dry run, reports only
 *   node scripts/backfill-ledger.cjs --apply          # writes
 *   node scripts/backfill-ledger.cjs --tenant <id>    # one tenant
 *   node scripts/backfill-ledger.cjs --apply --tenant <id>
 *
 * Requires DATABASE_URL and a generated Prisma client. Take a verified
 * pg_dump before running with --apply -- see the deploy record in
 * docs/ACCOUNTING_ROADMAP.md for why the obvious `pg_dump -Fc` of Neon is not
 * restorable outside Neon.
 *
 * See docs/ACCOUNTING_ROADMAP.md section 4.
 */
const { PrismaClient, Prisma } = require('@prisma/client');

/**
 * The engine is loaded from its BUILT output, not from `@billnova/billing-engine`.
 *
 * That package's `exports` points at `src/index.ts` -- TypeScript source --
 * which is what lets Nest and ts-jest resolve it without a build step. A plain
 * Node script cannot require TypeScript, so it reaches for `dist` instead and
 * says what to do when it is not there. This is the same gap the 7 December
 * deploy hit, when the engine turned out never to have been shipped as a real
 * package (see the deploy record in docs/ACCOUNTING_ROADMAP.md).
 */
const ENGINE_DIST = require('path').join(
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
} catch (e) {
  console.error(
    'The billing engine has not been built.\n\n' +
      '  pnpm --filter @billnova/billing-engine build\n\n' +
      `Looked for: ${ENGINE_DIST}`,
  );
  process.exit(1);
}
const {
  DEFAULT_CHART_OF_ACCOUNTS,
  DEFAULT_POSTING_MAP,
  postDocument,
  toAmount,
  toFixedString,
  trialBalance,
} = engine;

const APPLY = process.argv.includes('--apply');
const tenantArg = process.argv.indexOf('--tenant');
const ONLY_TENANT = tenantArg >= 0 ? process.argv[tenantArg + 1] : null;

const prisma = new PrismaClient();

const D = Prisma.Decimal;

/** Sums a head across a document's lines, exactly as the write path stores it. */
function headSum(items, key) {
  return (items || []).reduce((acc, i) => acc.plus(toAmount(i[key] ?? 0)), toAmount(0));
}

function taxOf(doc) {
  return {
    cgst: headSum(doc.items, 'cgstAmount'),
    sgst: headSum(doc.items, 'sgstAmount'),
    igst: headSum(doc.items, 'igstAmount'),
    cess: headSum(doc.items, 'cessAmount'),
  };
}

const instrumentFor = (method) => (method === 'CASH' ? 'cash' : 'bank');

const paymentVoucherNumber = (prefix, id) =>
  `${prefix}-${String(id).slice(0, 8).toUpperCase()}`;

/* ─── Seeding the chart ──────────────────────────────────────────────────── */

async function seedChart(tenantId) {
  const chart = DEFAULT_CHART_OF_ACCOUNTS;

  const existing = await prisma.ledgerGroup.findMany({
    where: { tenantId },
    select: { id: true, code: true },
  });
  const groupId = new Map(existing.map((g) => [g.code, g.id]));

  let remaining = chart.groups.filter((g) => !groupId.has(g.code));

  while (remaining.length > 0) {
    const placeable = remaining.filter(
      (g) => g.parent === null || groupId.has(g.parent),
    );
    if (placeable.length === 0) {
      throw new Error(
        `Unresolvable group parents: ${remaining.map((g) => g.code).join(', ')}`,
      );
    }
    for (const g of placeable) {
      const row = await prisma.ledgerGroup.create({
        data: {
          tenantId,
          code: g.code,
          name: g.name,
          nature: g.nature,
          parentId: g.parent ? groupId.get(g.parent) : null,
          isReserved: Boolean(g.reserved),
          sortOrder: chart.groups.indexOf(g),
        },
        select: { id: true, code: true },
      });
      groupId.set(row.code, row.id);
    }
    remaining = remaining.filter((g) => !groupId.has(g.code));
  }

  const have = new Set(
    (await prisma.ledger.findMany({ where: { tenantId }, select: { code: true } }))
      .map((l) => l.code),
  );

  for (const l of chart.ledgers) {
    if (have.has(l.code)) continue;
    await prisma.ledger.create({
      data: {
        tenantId,
        code: l.code,
        name: l.name,
        groupId: groupId.get(l.group),
        nature: l.nature,
        isPartyLedger: Boolean(l.isPartyLedger),
        isReserved: Boolean(l.reserved),
        sortOrder: chart.ledgers.indexOf(l),
      },
    });
  }

  const ledgers = await prisma.ledger.findMany({
    where: { tenantId, deletedAt: null },
    select: { id: true, code: true, isPartyLedger: true },
  });

  return new Map(ledgers.map((l) => [l.code, l]));
}

/* ─── Collecting a tenant's documents ───────────────────────────────────── */

async function collect(tenantId) {
  const [invoices, purchases, receipts, payments, creditNotes, debitNotes] =
    await Promise.all([
      prisma.invoice.findMany({
        where: {
          tenantId,
          deletedAt: null,
          status: { notIn: ['DRAFT', 'VOID'] },
        },
        include: { items: true },
      }),
      prisma.purchaseInvoice.findMany({
        where: { tenantId, deletedAt: null, status: { not: 'CANCELLED' } },
        include: { items: true },
      }),
      prisma.payment.findMany({ where: { tenantId, deletedAt: null } }),
      prisma.purchasePayment.findMany({ where: { tenantId, deletedAt: null } }),
      prisma.creditNote.findMany({
        where: { tenantId, deletedAt: null, status: 'ISSUED' },
        include: { items: true },
      }),
      prisma.debitNote.findMany({
        where: { tenantId, deletedAt: null, status: 'ISSUED' },
        include: { items: true },
      }),
    ]);

  const docs = [];

  for (const i of invoices) {
    docs.push({
      date: i.date,
      label: i.invoiceNumber,
      doc: {
        sourceType: 'SALES_INVOICE',
        sourceId: i.id,
        number: i.invoiceNumber,
        date: i.date,
        partyId: i.customerId,
        taxableValue: i.subTotal,
        tax: taxOf(i),
        roundOff: i.roundOff ?? 0,
        total: i.totalAmount,
        narration: `Sales ${i.invoiceNumber}`,
      },
    });
  }

  for (const p of purchases) {
    docs.push({
      date: p.date,
      label: p.purchaseNumber,
      doc: {
        sourceType: 'PURCHASE_INVOICE',
        sourceId: p.id,
        number: p.purchaseNumber,
        date: p.date,
        partyId: p.vendorId,
        taxableValue: p.subTotal,
        tax: taxOf(p),
        roundOff: p.roundOff ?? 0,
        total: p.totalAmount,
        narration: `Purchase ${p.billNumber || p.purchaseNumber}`,
      },
    });
  }

  for (const r of receipts) {
    const number = paymentVoucherNumber('RV', r.id);
    docs.push({
      date: r.date,
      label: number,
      doc: {
        sourceType: 'PAYMENT_RECEIVED',
        sourceId: r.id,
        number,
        date: r.date,
        partyId: r.customerId,
        settled: r.amount,
        instrument: instrumentFor(r.method),
        narration: `Receipt ${number}`,
      },
    });
  }

  for (const p of payments) {
    const number = paymentVoucherNumber('PV', p.id);
    docs.push({
      date: p.date,
      label: number,
      doc: {
        sourceType: 'PAYMENT_MADE',
        sourceId: p.id,
        number,
        date: p.date,
        partyId: p.vendorId,
        settled: p.amount,
        instrument: instrumentFor(p.method),
        narration: `Payment ${number}`,
      },
    });
  }

  for (const n of creditNotes) {
    docs.push({
      date: n.date,
      label: n.creditNoteNumber,
      doc: {
        sourceType: 'CREDIT_NOTE',
        sourceId: n.id,
        number: n.creditNoteNumber,
        date: n.date,
        partyId: n.customerId,
        taxableValue: n.subTotal,
        tax: taxOf(n),
        roundOff: n.roundOff ?? 0,
        total: n.totalAmount,
        narration: `Credit note ${n.creditNoteNumber}`,
      },
    });
  }

  for (const n of debitNotes) {
    docs.push({
      date: n.date,
      label: n.debitNoteNumber,
      doc: {
        sourceType: 'DEBIT_NOTE',
        sourceId: n.id,
        number: n.debitNoteNumber,
        date: n.date,
        partyId: n.vendorId,
        taxableValue: n.subTotal,
        tax: taxOf(n),
        roundOff: n.roundOff ?? 0,
        total: n.totalAmount,
        narration: `Debit note ${n.debitNoteNumber}`,
      },
    });
  }

  // Oldest first, so the Day Book reads chronologically.
  docs.sort((a, b) => new Date(a.date) - new Date(b.date));

  return docs;
}

/* ─── Writing one entry ─────────────────────────────────────────────────── */

async function persist(tenantId, entry, ledgers, isManual = false) {
  const voucher = await prisma.voucher.upsert({
    where: {
      tenantId_type_number: {
        tenantId,
        type: entry.voucher.type,
        number: entry.voucher.number,
      },
    },
    create: {
      tenantId,
      type: entry.voucher.type,
      number: entry.voucher.number,
      date: entry.voucher.date,
      narration: entry.voucher.narration ?? null,
      isManual,
    },
    update: {},
    select: { id: true },
  });

  const created = await prisma.journalEntry.create({
    data: {
      tenantId,
      voucherId: voucher.id,
      sourceType: entry.sourceType,
      sourceId: entry.sourceId,
      revision: entry.revision,
      date: entry.voucher.date,
      totalDebit: entry.totalDebit,
      totalCredit: entry.totalCredit,
    },
    select: { id: true },
  });

  await prisma.journalLine.createMany({
    data: entry.lines.map((l, i) => ({
      tenantId,
      entryId: created.id,
      ledgerId: ledgers.get(l.ledger).id,
      ledgerCode: l.ledger,
      debit: l.debit,
      credit: l.credit,
      partyId: l.partyId ?? null,
      narration: l.narration ?? null,
      sortOrder: i,
      date: entry.voucher.date,
    })),
  });

  return created.id;
}

/* ─── Main ──────────────────────────────────────────────────────────────── */

async function run() {
  const tenants = await prisma.tenant.findMany({
    where: {
      deletedAt: null,
      ...(ONLY_TENANT ? { id: ONLY_TENANT } : {}),
    },
    select: { id: true, name: true, slug: true },
    orderBy: { createdAt: 'asc' },
  });

  if (tenants.length === 0) {
    console.log('No tenants matched. Nothing to do.');
    return;
  }

  console.log(
    `${APPLY ? 'APPLYING' : 'DRY RUN'} -- ledger backfill over ${tenants.length} tenant(s)\n`,
  );

  const summary = [];
  let grandFailures = 0;
  let grandInert = 0;

  for (const tenant of tenants) {
    const docs = await collect(tenant.id);

    const already = new Set(
      (
        await prisma.journalEntry.findMany({
          where: { tenantId: tenant.id },
          select: { sourceType: true, sourceId: true },
        })
      ).map((e) => `${e.sourceType}:${e.sourceId}`),
    );

    const todo = docs.filter(
      (d) => !already.has(`${d.doc.sourceType}:${d.doc.sourceId}`),
    );

    let ledgers = null;
    if (APPLY && todo.length > 0) {
      ledgers = await seedChart(tenant.id);
    }

    const entries = [];
    const failures = [];
    const inert = [];
    let posted = 0;

    for (const { doc, label } of todo) {
      // A document with no value is not an accounting event, so there is
      // nothing to post and nothing wrong. The engine rightly refuses it --
      // a journal entry of zero debits and zero credits is noise in the Day
      // Book -- but refusing is not failing, and reporting it as a failure
      // would mean every future run of this script reports the same failure
      // forever. An operator who sees a permanent "1 failed" stops reading
      // the failure list, which is exactly when the real one slips past.
      //
      // Live data has these: `asd212` is a RECEIVED purchase bill with one
      // item and a zero total, i.e. somebody testing the form in production.
      if (toAmount(doc.total).isZero() && toAmount(doc.settled).isZero()) {
        inert.push({ label, type: doc.sourceType });
        continue;
      }

      let entry;
      try {
        // The same pure function the API calls. A document that cannot post is
        // reported with its number and its reason rather than stopping the run,
        // because one bad historic row must not block the other 300.
        entry = postDocument(doc, { map: DEFAULT_POSTING_MAP });
      } catch (e) {
        failures.push({
          label,
          type: doc.sourceType,
          reason: e.message.replace(/\s+/g, ' ').slice(0, 160),
        });
        continue;
      }

      entries.push(entry);

      if (APPLY) {
        try {
          await persist(tenant.id, entry, ledgers);
          posted += 1;
        } catch (e) {
          failures.push({
            label,
            type: doc.sourceType,
            reason: `write failed: ${e.message.replace(/\s+/g, ' ').slice(0, 140)}`,
          });
        }
      }
    }

    // The check that makes this a test and not just a migration: the Trial
    // Balance over everything that would be posted has to tie exactly.
    const engineLedgers = DEFAULT_CHART_OF_ACCOUNTS.ledgers.map((l) => ({
      ...l,
      openingBalance: undefined,
    }));
    const tb = entries.length
      ? trialBalance(entries, engineLedgers)
      : { ties: true, totalDebit: toAmount(0), totalCredit: toAmount(0), difference: toAmount(0) };

    summary.push({
      tenant: tenant.slug,
      documents: docs.length,
      skipped: docs.length - todo.length,
      zeroValue: inert.length,
      entries: entries.length,
      posted: APPLY ? posted : 0,
      failures: failures.length,
      debit: toFixedString(tb.totalDebit),
      credit: toFixedString(tb.totalCredit),
      ties: tb.ties,
    });

    grandFailures += failures.length;
    grandInert += inert.length;

    if (inert.length > 0) {
      console.log(
        `  ${tenant.slug}: ${inert.length} zero-value document(s), nothing to post -- ` +
          inert
            .slice(0, 5)
            .map((d) => `${d.type} ${d.label}`)
            .join(', ') +
          (inert.length > 5 ? `, ... and ${inert.length - 5} more` : ''),
      );
    }

    if (failures.length > 0) {
      console.log(`  ${tenant.slug}: ${failures.length} document(s) could not post`);
      for (const f of failures.slice(0, 10)) {
        console.log(`    ${f.type} ${f.label}: ${f.reason}`);
      }
      if (failures.length > 10) {
        console.log(`    ... and ${failures.length - 10} more`);
      }
    }

    if (!tb.ties) {
      console.log(
        `  ${tenant.slug}: TRIAL BALANCE DOES NOT TIE -- difference ${toFixedString(tb.difference)}`,
      );
    }
  }

  console.log('\nPer tenant:');
  console.table(summary);

  const totalEntries = summary.reduce((a, s) => a + s.entries, 0);
  const allTie = summary.every((s) => s.ties);

  console.log(
    `\n${APPLY ? 'Posted' : 'Would post'} ${totalEntries} journal entries. ` +
      `Trial Balance ties for every tenant: ${allTie ? 'YES' : 'NO'}. ` +
      `Documents that could not post: ${grandFailures}. ` +
      `Zero-value documents with nothing to post: ${grandInert}.`,
  );

  if (!APPLY) {
    console.log('\nDry run -- nothing was written. Re-run with --apply to write.');
  } else {
    // Verification pass: read the ledger back out of the database and check it
    // ties there too, not only in memory. A Decimal that lost scale on the way
    // in would show up here and nowhere else.
    console.log('\nVerifying from the database:');
    const verify = [];
    for (const tenant of tenants) {
      const agg = await prisma.journalLine.aggregate({
        where: { tenantId: tenant.id },
        _sum: { debit: true, credit: true },
      });
      const d = toAmount(agg._sum.debit ?? 0);
      const c = toAmount(agg._sum.credit ?? 0);
      verify.push({
        tenant: tenant.slug,
        grossDebit: toFixedString(d),
        grossCredit: toFixedString(c),
        ties: d.equals(c),
      });
    }
    console.table(verify);
    // These columns are deliberately named differently from the per-tenant
    // table above, because they are a different measurement and the two do
    // not agree -- nor should they.
    //
    // The table above is a Trial Balance: it NETS each ledger, so a cash
    // ledger debited by a sale and credited by a receipt contributes only the
    // difference. This table is a gross footing: it sums every line as
    // written. Gross is therefore always the larger of the two, and on real
    // data it is much larger -- care32diamonds nets 44,500 and foots 73,500.
    //
    // Both tie, and they tie for different reasons, which is the point of
    // running both: netting proves the statement balances, footing proves no
    // line lost scale on the way into Postgres. Labelling both "debit" would
    // make the gap look like the backfill inventing money.
    console.log(
      verify.every((v) => v.ties)
        ? 'RESULT: PASS -- gross debits equal gross credits for every tenant, read from journal_lines.\n' +
          '(Gross footing, not the netted Trial Balance above. The two differ by design -- see the note in this script.)'
        : 'RESULT: FAIL -- a tenant does not tie in the database. Investigate before enabling accounting.',
    );
  }
}

run()
  .catch((e) => {
    console.error('\nBackfill failed:', e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
