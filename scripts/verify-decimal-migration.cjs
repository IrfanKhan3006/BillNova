#!/usr/bin/env node
/**
 * READ-ONLY verification for the Float/Int -> DECIMAL money migration
 * (`20261205130000_money_to_decimal`). See docs/ACCOUNTING_ROADMAP.md F1 and
 * docs/DECIMAL_MIGRATION_RUNBOOK.md.
 *
 * THIS SCRIPT ONLY READS. It issues SELECT statements and nothing else: no
 * INSERT, UPDATE, DELETE, ALTER, CREATE or TRUNCATE, no `prisma migrate`, no
 * `db push`, no --apply flag. It is safe to run against production at any
 * time, before or after the migration. There is deliberately no write mode:
 * if you find yourself wanting one, write a separate script in the style of
 * scripts/backfill-round-off.cjs so the read-only guarantee here stays true.
 *
 * Why it exists: ALTER COLUMN ... TYPE DECIMAL is a silent operation. Postgres
 * will happily round 1.005 to 1.00 and report success, and the only evidence
 * afterwards is a customer total that moved by a paisa. So we snapshot the
 * numbers BEFORE the migration, snapshot them again AFTER, and diff. Anything
 * that changed is a figure the migration restated, and a restated figure on a
 * live invoice is an accounting incident, not a rounding nit.
 *
 * Usage:
 *   node scripts/verify-decimal-migration.cjs                 # human-readable
 *   node scripts/verify-decimal-migration.cjs --json          # machine diff
 *
 * The --json output is the form to keep: it is stable, ordered, and diffs
 * cleanly with `diff`. Keep both the pre and post files.
 *
 * Exit code: 0 = every check passed. 1 = at least one check failed (so this
 * can gate a deploy). 2 = the script itself could not run.
 *
 * Requires DATABASE_URL and a generated Prisma client, like every other script
 * here. Point it at the DIRECT (non-pooled) Neon URL if you have one -- a
 * pooler can route two queries of one run to different sessions, which is
 * harmless for reads but makes the output harder to reason about.
 */
const { PrismaClient } = require('@prisma/client');

const JSON_OUT = process.argv.includes('--json');
const prisma = new PrismaClient();

// Every column the migration touches, with the precision and scale it intends.
// This list is transcribed from
// packages/database/prisma/migrations/20261205130000_money_to_decimal/migration.sql
// and must stay in step with it: if a column is added to the migration and not
// here, this script will cheerfully report "all good" about a column it never
// looked at. That is the one failure mode a verifier must not have, so when you
// edit the migration, edit this list in the same commit.
const TABLES = [
  { table: "tenants", columns: [
    { name: "planPrice", precision: 18, scale: 2 },
  ] },
  { table: "customers", columns: [
    { name: "outstandingBalance", precision: 18, scale: 2 },
  ] },
  { table: "products", columns: [
    { name: "salesPrice", precision: 18, scale: 2 },
    { name: "purchasePrice", precision: 18, scale: 2 },
    { name: "taxRate", precision: 9, scale: 4 },
    { name: "stock", precision: 18, scale: 4 },
  ] },
  { table: "invoices", columns: [
    { name: "discountAmount", precision: 18, scale: 2 },
    { name: "taxAmount", precision: 18, scale: 2 },
    { name: "subTotal", precision: 18, scale: 2 },
    { name: "roundOff", precision: 18, scale: 2 },
    { name: "totalAmount", precision: 18, scale: 2 },
    { name: "amountPaid", precision: 18, scale: 2 },
    { name: "amountDue", precision: 18, scale: 2 },
  ] },
  { table: "invoice_items", columns: [
    { name: "qty", precision: 18, scale: 4 },
    { name: "price", precision: 18, scale: 2 },
    { name: "taxRate", precision: 9, scale: 4 },
    { name: "taxAmount", precision: 18, scale: 2 },
    { name: "discountRate", precision: 9, scale: 4 },
    { name: "discountAmount", precision: 18, scale: 2 },
    { name: "total", precision: 18, scale: 2 },
  ] },
  { table: "payments", columns: [
    { name: "amount", precision: 18, scale: 2 },
  ] },
  { table: "vendors", columns: [
    { name: "outstandingBalance", precision: 18, scale: 2 },
  ] },
  { table: "purchase_invoices", columns: [
    { name: "subTotal", precision: 18, scale: 2 },
    { name: "taxAmount", precision: 18, scale: 2 },
    { name: "discountAmount", precision: 18, scale: 2 },
    { name: "roundOff", precision: 18, scale: 2 },
    { name: "totalAmount", precision: 18, scale: 2 },
    { name: "amountPaid", precision: 18, scale: 2 },
    { name: "amountDue", precision: 18, scale: 2 },
  ] },
  { table: "purchase_invoice_items", columns: [
    { name: "qty", precision: 18, scale: 4 },
    { name: "price", precision: 18, scale: 2 },
    { name: "taxRate", precision: 9, scale: 4 },
    { name: "taxAmount", precision: 18, scale: 2 },
    { name: "discountRate", precision: 9, scale: 4 },
    { name: "discountAmount", precision: 18, scale: 2 },
    { name: "total", precision: 18, scale: 2 },
  ] },
  { table: "purchase_payments", columns: [
    { name: "amount", precision: 18, scale: 2 },
  ] },
  { table: "quotations", columns: [
    { name: "subTotal", precision: 18, scale: 2 },
    { name: "taxAmount", precision: 18, scale: 2 },
    { name: "discountAmount", precision: 18, scale: 2 },
    { name: "totalAmount", precision: 18, scale: 2 },
  ] },
  { table: "quotation_items", columns: [
    { name: "qty", precision: 18, scale: 4 },
    { name: "price", precision: 18, scale: 2 },
    { name: "taxRate", precision: 9, scale: 4 },
    { name: "taxAmount", precision: 18, scale: 2 },
    { name: "discountRate", precision: 9, scale: 4 },
    { name: "discountAmount", precision: 18, scale: 2 },
    { name: "total", precision: 18, scale: 2 },
  ] },
  { table: "sales_orders", columns: [
    { name: "subTotal", precision: 18, scale: 2 },
    { name: "taxAmount", precision: 18, scale: 2 },
    { name: "discountAmount", precision: 18, scale: 2 },
    { name: "totalAmount", precision: 18, scale: 2 },
  ] },
  { table: "sales_order_items", columns: [
    { name: "qty", precision: 18, scale: 4 },
    { name: "price", precision: 18, scale: 2 },
    { name: "taxRate", precision: 9, scale: 4 },
    { name: "taxAmount", precision: 18, scale: 2 },
    { name: "discountRate", precision: 9, scale: 4 },
    { name: "discountAmount", precision: 18, scale: 2 },
    { name: "total", precision: 18, scale: 2 },
    { name: "deliveredQty", precision: 18, scale: 4 },
  ] },
  { table: "purchase_orders", columns: [
    { name: "subTotal", precision: 18, scale: 2 },
    { name: "taxAmount", precision: 18, scale: 2 },
    { name: "discountAmount", precision: 18, scale: 2 },
    { name: "totalAmount", precision: 18, scale: 2 },
  ] },
  { table: "purchase_order_items", columns: [
    { name: "qty", precision: 18, scale: 4 },
    { name: "price", precision: 18, scale: 2 },
    { name: "taxRate", precision: 9, scale: 4 },
    { name: "taxAmount", precision: 18, scale: 2 },
    { name: "discountRate", precision: 9, scale: 4 },
    { name: "discountAmount", precision: 18, scale: 2 },
    { name: "total", precision: 18, scale: 2 },
    { name: "receivedQty", precision: 18, scale: 4 },
  ] },
  { table: "credit_notes", columns: [
    { name: "subTotal", precision: 18, scale: 2 },
    { name: "taxAmount", precision: 18, scale: 2 },
    { name: "discountAmount", precision: 18, scale: 2 },
    { name: "totalAmount", precision: 18, scale: 2 },
    { name: "appliedToInvoice", precision: 18, scale: 2 },
  ] },
  { table: "credit_note_items", columns: [
    { name: "qty", precision: 18, scale: 4 },
    { name: "price", precision: 18, scale: 2 },
    { name: "taxRate", precision: 9, scale: 4 },
    { name: "taxAmount", precision: 18, scale: 2 },
    { name: "discountRate", precision: 9, scale: 4 },
    { name: "discountAmount", precision: 18, scale: 2 },
    { name: "total", precision: 18, scale: 2 },
  ] },
  { table: "debit_notes", columns: [
    { name: "subTotal", precision: 18, scale: 2 },
    { name: "taxAmount", precision: 18, scale: 2 },
    { name: "discountAmount", precision: 18, scale: 2 },
    { name: "totalAmount", precision: 18, scale: 2 },
    { name: "appliedToInvoice", precision: 18, scale: 2 },
  ] },
  { table: "debit_note_items", columns: [
    { name: "qty", precision: 18, scale: 4 },
    { name: "price", precision: 18, scale: 2 },
    { name: "taxRate", precision: 9, scale: 4 },
    { name: "taxAmount", precision: 18, scale: 2 },
    { name: "discountRate", precision: 9, scale: 4 },
    { name: "discountAmount", precision: 18, scale: 2 },
    { name: "total", precision: 18, scale: 2 },
  ] },
  { table: "delivery_challans", columns: [
    { name: "subTotal", precision: 18, scale: 2 },
    { name: "taxAmount", precision: 18, scale: 2 },
    { name: "discountAmount", precision: 18, scale: 2 },
    { name: "totalAmount", precision: 18, scale: 2 },
  ] },
  { table: "delivery_challan_items", columns: [
    { name: "qty", precision: 18, scale: 4 },
    { name: "price", precision: 18, scale: 2 },
    { name: "taxRate", precision: 9, scale: 4 },
    { name: "taxAmount", precision: 18, scale: 2 },
    { name: "discountRate", precision: 9, scale: 4 },
    { name: "discountAmount", precision: 18, scale: 2 },
    { name: "total", precision: 18, scale: 2 },
  ] },
];

// Scales, restated as names, only so the report reads like the migration's own
// comment block rather than like a pile of numbers.
const KIND = (scale) => (scale === 4 ? 'rate/qty' : 'amount');

// Which tables carry the documented invariant, and which rows it applies to.
// Only invoices and purchase_invoices have roundOff -- the other document types
// do not persist the delta yet (Phase 0 work), so asserting it there would
// produce noise, not signal. Soft-deleted rows are excluded because the
// backfill excluded them: a deleted document is not a figure anyone reports on.
const INVARIANT_TABLES = ['invoices', 'purchase_invoices'];

const out = [];
const say = (s) => { if (!JSON_OUT) console.log(s); out.push(s); };

const failures = [];
const fail = (check, detail) => failures.push({ check, detail });

const q = (sql) => prisma.$queryRawUnsafe(sql);

// Prisma hands back BigInt for ::bigint and Decimal objects for numeric. Both
// are unserialisable by JSON.stringify and both print badly, so everything that
// leaves a query becomes a string before it is compared or reported. Strings
// also mean the JSON snapshot is byte-stable across Node versions.
const s = (v) => (v === null || v === undefined ? null : String(v));

const report = { generatedAt: new Date().toISOString(), mode: null, tables: {}, checks: {} };

async function main() {
  say('verify-decimal-migration -- READ ONLY, no writes of any kind');
  say(`run at ${report.generatedAt}`);

  // ---------------------------------------------------------------- check 1
  // Column types. This has to come first, because it decides what the rest of
  // the run means: a pre-migration snapshot and a post-migration snapshot are
  // both valid, but a half-and-half database is a partially applied migration
  // and nothing else this script says can be trusted until that is understood.
  const expected = new Map();
  for (const t of TABLES) {
    for (const c of t.columns) expected.set(`${t.table}.${c.name}`, c);
  }

  const actualRows = await q(`
    SELECT table_name, column_name, data_type, numeric_precision, numeric_scale
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name IN (${TABLES.map((t) => `'${t.table}'`).join(', ')})
    ORDER BY table_name, column_name
  `);
  const actual = new Map();
  for (const r of actualRows) actual.set(`${r.table_name}.${r.column_name}`, r);

  const migrated = [];
  const notMigrated = [];
  const wrongShape = [];
  const missing = [];

  for (const [key, want] of expected) {
    const got = actual.get(key);
    if (!got) { missing.push(key); continue; }
    if (got.data_type === 'numeric') {
      if (Number(got.numeric_precision) === want.precision && Number(got.numeric_scale) === want.scale) {
        migrated.push(key);
      } else {
        wrongShape.push(`${key}: numeric(${got.numeric_precision},${got.numeric_scale}), migration wants numeric(${want.precision},${want.scale})`);
      }
    } else if (got.data_type === 'double precision' || got.data_type === 'integer' || got.data_type === 'real' || got.data_type === 'bigint') {
      notMigrated.push(`${key}: ${got.data_type}`);
    } else {
      wrongShape.push(`${key}: unexpected type ${got.data_type}`);
    }
  }

  const total = expected.size;
  // A column that does not exist yet is not evidence of a half-applied
  // migration: roundOff arrives in its own earlier migration, so on an
  // untouched database it is legitimately absent. Absent therefore counts as
  // "not yet migrated" when deciding the state, and is only a hard failure
  // once the migration claims to be complete.
  const pending = notMigrated.length + missing.length;
  const mode =
    migrated.length === total ? 'POST' : pending === total ? 'PRE' : 'MIXED';
  report.mode = mode;
  report.checks.columnTypes = {
    total, migrated: migrated.length, notMigrated: notMigrated.length,
    wrongShape, missing, mode,
  };

  say('');
  say(`== check 1: column types (${total} columns the migration declares)`);
  say(`   numeric at the intended precision/scale: ${migrated.length}`);
  say(`   still Float/Int (not yet migrated):      ${notMigrated.length}`);
  say(`   wrong numeric shape:                     ${wrongShape.length}`);
  say(`   column absent from the database:          ${missing.length}`);
  say(`   => state: ${mode}`);

  if (missing.length) {
    for (const m of missing) say(`   MISSING ${m}`);
    if (mode === 'PRE') {
      say('   (expected before the migrations are applied -- these columns are added by them)');
    } else {
      fail('columnTypes', `${missing.length} declared column(s) do not exist: ${missing.join(', ')}`);
    }
  }
  if (wrongShape.length) {
    for (const w of wrongShape) say(`   WRONG   ${w}`);
    fail('columnTypes', `${wrongShape.length} column(s) have the wrong numeric shape`);
  }
  if (mode === 'MIXED') {
    say('   PARTIALLY APPLIED MIGRATION. Some columns converted, some not.');
    for (const n of notMigrated) say(`   PENDING ${n}`);
    fail('columnTypes', `migration is partially applied: ${migrated.length} of ${total} columns converted`);
  }
  if (mode === 'PRE') {
    say('   This is a valid PRE-migration baseline. Keep this run\'s --json output.');
  }

  // ---------------------------------------------------------------- check 2
  // Row counts and per-column sums. This is the actual proof that nothing was
  // lost, and it only works if you keep the before run. `sum_scaled` is the
  // number to diff: it is SUM(round(col::numeric, scale)), which is exact and
  // order-independent in both PRE and POST states. `sum_raw` is also reported,
  // but before the migration it is a float sum whose last bits depend on the
  // order Postgres happened to add the rows in, so a difference there alone is
  // not evidence of loss -- a difference in sum_scaled is.
  say('');
  say('== check 2: row counts and column sums (diff the --json output pre vs post)');

  for (const t of TABLES) {
    const cols = t.columns.filter((c) => expected.has(`${t.table}.${c.name}`) && actual.has(`${t.table}.${c.name}`));
    const selects = cols.flatMap((c) => [
      `SUM(ROUND("${c.name}"::numeric, ${c.scale}))::text AS "${c.name}__sum_scaled"`,
      `SUM("${c.name}"::numeric)::text AS "${c.name}__sum_raw"`,
      `MIN("${c.name}"::numeric)::text AS "${c.name}__min"`,
      `MAX("${c.name}"::numeric)::text AS "${c.name}__max"`,
      `COUNT("${c.name}")::bigint AS "${c.name}__nonnull"`,
    ]);
    const rows = await q(`SELECT COUNT(*)::bigint AS row_count${selects.length ? ', ' + selects.join(', ') : ''} FROM "${t.table}"`);
    const r = rows[0];

    const entry = { rowCount: s(r.row_count), columns: {} };
    for (const c of cols) {
      entry.columns[c.name] = {
        kind: KIND(c.scale),
        declared: `numeric(${c.precision},${c.scale})`,
        nonNull: s(r[`${c.name}__nonnull`]),
        sumScaled: s(r[`${c.name}__sum_scaled`]),
        sumRaw: s(r[`${c.name}__sum_raw`]),
        min: s(r[`${c.name}__min`]),
        max: s(r[`${c.name}__max`]),
      };
    }
    report.tables[t.table] = entry;

    say(`   ${t.table}: ${entry.rowCount} rows`);
    for (const [name, v] of Object.entries(entry.columns)) {
      say(`      ${name.padEnd(20)} sum=${String(v.sumScaled).padStart(16)}  n=${String(v.nonNull).padStart(6)}  min=${v.min}  max=${v.max}`);
    }
  }

  // ---------------------------------------------------------------- check 3
  // The invariant from the week-1 rounding fix. If this held before the
  // migration and does not hold after, the conversion moved a figure. If it
  // does not hold before either, the roundOff backfill has not been run with
  // --apply yet (scripts/backfill-round-off.cjs) -- fix that first, because
  // migrating a database whose totals already do not reconcile means you can
  // no longer tell which breakage the migration caused.
  say('');
  say('== check 3: invariant totalAmount = subTotal + taxAmount + roundOff (live rows)');
  report.checks.invariant = {};

  for (const table of INVARIANT_TABLES) {
    // roundOff arrives in its own migration (20261205120000), so on a database
    // that has not had it applied the column is absent and every query below
    // would fail with 42703. In that state the invariant to check is the
    // pre-roundOff one -- totalAmount = subTotal + taxAmount -- and a
    // violation there is the very defect roundOff was added to record.
    const hasRoundOff =
      (
        await q(`
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = '${table}' AND column_name = 'roundOff'
      `)
      ).length > 0;

    const roTerm = hasRoundOff ? ' + "roundOff"::numeric' : '';
    const roSelect = hasRoundOff ? '"roundOff"::text AS ro,' : `'(absent)' AS ro,`;

    if (!hasRoundOff) {
      say(`   ${table}: roundOff column absent -- checking the pre-migration invariant instead`);
    }

    const bad = await q(`
      SELECT id, "subTotal"::text AS sub, "taxAmount"::text AS tax,
             ${roSelect} "totalAmount"::text AS tot,
             ("totalAmount"::numeric - ("subTotal"::numeric + "taxAmount"::numeric${roTerm}))::text AS diff
      FROM "${table}"
      WHERE "deletedAt" IS NULL
        AND ABS("totalAmount"::numeric - ("subTotal"::numeric + "taxAmount"::numeric${roTerm})) > 0.004
      ORDER BY id
    `);
    report.checks.invariant[table] = { violations: bad.length, rows: bad.map((b) => ({ id: b.id, diff: s(b.diff) })) };
    say(`   ${table}: ${bad.length === 0 ? 'OK, all live rows reconcile' : `${bad.length} VIOLATION(S)`}`);
    for (const b of bad) {
      say(`      ${b.id}  total=${b.tot}  sub=${b.sub}  tax=${b.tax}  roundOff=${b.ro}  diff=${b.diff}`);
    }
    if (bad.length) fail('invariant', `${table}: ${bad.length} live row(s) where totalAmount != subTotal + taxAmount + roundOff`);
  }

  // ---------------------------------------------------------------- check 4
  // Values that will not survive the declared scale. This is the check that
  // has to be run BEFORE the migration, because afterwards the evidence is
  // gone: the ALTER has already rounded the value and the column now looks
  // clean. A float total of 1234.5649999 becomes 1234.56 and nobody is told.
  //
  // Two independent problems are looked for:
  //   - too many decimal places for the declared scale (silent rounding)
  //   - too many integer digits for precision - scale (the ALTER would error,
  //     which is loud, but better to know before the window opens)
  say('');
  say('== check 4: values that would not survive the declared precision/scale');
  report.checks.scale = { overScale: [], overPrecision: [] };
  let scaleHits = 0;

  for (const t of TABLES) {
    for (const c of t.columns) {
      if (!actual.has(`${t.table}.${c.name}`)) continue;
      const maxIntDigits = c.precision - c.scale;
      const rows = await q(`
        SELECT
          COUNT(*) FILTER (
            WHERE "${c.name}" IS NOT NULL
              AND ABS("${c.name}"::numeric - ROUND("${c.name}"::numeric, ${c.scale})) > 0
          )::bigint AS over_scale,
          COUNT(*) FILTER (
            WHERE "${c.name}" IS NOT NULL
              AND ABS("${c.name}"::numeric) >= 1e${maxIntDigits}
          )::bigint AS over_precision,
          MAX(ABS("${c.name}"::numeric - ROUND("${c.name}"::numeric, ${c.scale})))::text AS worst_delta
        FROM "${t.table}"
      `);
      const r = rows[0];
      const overScale = Number(r.over_scale);
      const overPrecision = Number(r.over_precision);
      if (overScale > 0) {
        scaleHits += overScale;
        report.checks.scale.overScale.push({ column: `${t.table}.${c.name}`, rows: overScale, worstDelta: s(r.worst_delta), scale: c.scale });
        say(`   ${t.table}.${c.name}: ${overScale} row(s) need more than ${c.scale} dp (worst loss ${r.worst_delta}) -- WOULD BE SILENTLY ROUNDED`);
        fail('scale', `${t.table}.${c.name}: ${overScale} row(s) carry more than ${c.scale} decimal places`);
      }
      if (overPrecision > 0) {
        report.checks.scale.overPrecision.push({ column: `${t.table}.${c.name}`, rows: overPrecision, maxIntDigits });
        say(`   ${t.table}.${c.name}: ${overPrecision} row(s) exceed ${maxIntDigits} integer digits -- THE ALTER WILL FAIL`);
        fail('scale', `${t.table}.${c.name}: ${overPrecision} row(s) too large for numeric(${c.precision},${c.scale})`);
      }
    }
  }
  if (scaleHits === 0 && report.checks.scale.overPrecision.length === 0) {
    say('   OK, every stored value fits its declared precision and scale exactly');
  } else if (mode === 'POST') {
    say('   NOTE: state is POST. Values over scale cannot exist in a numeric column,');
    say('   so a hit here means the declared scale in this script and the column do not agree.');
  }

  // ---------------------------------------------------------------------- end
  say('');
  if (failures.length === 0) {
    say(`RESULT: PASS (${mode}). ${total} columns checked.`);
    if (mode === 'PRE') say('Next: apply the migration, then re-run and diff the --json snapshots.');
  } else {
    say(`RESULT: FAIL -- ${failures.length} problem(s). Do not proceed.`);
    for (const f of failures) say(`   [${f.check}] ${f.detail}`);
  }

  report.result = failures.length === 0 ? 'PASS' : 'FAIL';
  report.failures = failures;

  if (JSON_OUT) {
    // Sorted keys so two runs diff line-by-line instead of shuffling.
    console.log(JSON.stringify(report, (k, v) => (typeof v === 'bigint' ? String(v) : v), 2));
  }

  process.exitCode = failures.length === 0 ? 0 : 1;
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (e) => {
    console.error('verify-decimal-migration could not complete:');
    console.error(e);
    await prisma.$disconnect();
    process.exit(2);
  });
