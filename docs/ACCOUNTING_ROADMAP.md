# BillCrafts → Tally-class ERP: Tech Lead Review & Plan

**Source** `Bill crafts feathers.docx` — BillCraft vs TallyPrime gap analysis, 15 proposed modules, 4 phases.
**Reviewed against** branch `develop` + live production data, 2026-12-05.
**Constraints taken as given** Solo engineer. Driver is a product bet (no signed prospect). Live DB read-only counts taken with approval.

---

## 0. Verdict first

The document is a competent feature inventory and its one architectural instruction — *build a centralized accounting engine, not isolated modules* — is correct and non-negotiable.

But the plan it implies is the wrong plan for this business right now, and the live data says why:

| Live production, 2026-12-05 | Count |
|---|---|
| Tenants | 17 |
| Tenants that issued any invoice in the last 30 days | **5** |
| Invoices, all time | 139 |
| Invoices in the last 30 days | 30 |
| Credit notes ever created | **0** |
| Debit notes ever created | **0** |
| Delivery challans ever created | **0** |

Credit Notes, Debit Notes and Delivery Challans are fully built — schema, API module, UI, tenant toggle — and have never been used once. That is the most important fact in this review. The constraint on BillCrafts is not missing features; it is that five businesses are billing on it. Adding GST returns, payroll and manufacturing to a product with five active users is building the same way again, thirty times over.

A solo engineer delivering the full document is a **15–18 month program** (sizing in §5). During it, no work goes into activation, onboarding or retention.

**Recommendation.** Commit to Phase 0 and Phase 1 only — the accounting foundation and core ledger — because they are genuinely load-bearing and cannot be retrofitted later. Then stop and re-decide Phase 2+ against real demand. §7 gives the specific signal to look for. The full plan to close every gap in the document is laid out in §5–6 regardless, so the decision is yours to make with the whole picture, not a narrowed one.

---

## 0b. Verification audit, 2026-12-06

Everything below was checked against the code, not against earlier claims in this document.

**Verified sound:**

| Check | Result |
|---|---|
| Migration drift (schema vs migration SQL) | **No drift.** 125 Decimal columns, exact match both directions; every one carries an explicit `@db` type |
| Non-Decimal additions covered by a migration | All 15 present (`stateCode`, `roundOff`, GST document fields, `uqc`) |
| Any `Float` left in the schema | None |
| Any `Int` quantity left | None — `qty`, `stock`, `deliveredQty`, `receivedQty` all `Decimal(18,4)` |
| API compiles and builds | `tsc` clean, `nest build` exit 0 |
| Web compiles | `tsc` clean |
| Tests | 82 passing (25 API + 57 billing-engine) |
| Posting engine purity | No Prisma, no I/O; only `@prisma/client` mention is a comment |
| Balance enforcement | Exact `Decimal` equality, no epsilon — confirmed by adversarial test, and lines round to paise at construction so in-memory matches stored |

**Material gap found — the posting engine is not a working feature:**

There are **zero Prisma models** for `Ledger`, `LedgerGroup`, `Voucher`, `JournalEntry`, `JournalLine` or `PostingRule`, and `postDocument` is **never called** anywhere in the API. The API imports only the money helpers from the engine. So the engine can compute a balanced journal entry in memory and prove it balances, but it cannot persist one, and no document posts to it.

This is the correct state for end of Phase 0 — the fixture was deliberately built before any database wiring (risk R1) — but it must not be mistaken for Phase 1 being underway. Persisting the ledger is the first task of Phase 1, and it is blocked on the chart-of-accounts decisions below, because question 1 changes those very models.

> **Superseded 8 Dec 2026.** This gap is closed: all six models exist, `postDocument` is called from all five document types, and the backfill has been rehearsed on production data. See Phase 1 below. The paragraph is kept because the reasoning for building the fixture first still stands.

**Phases 2–4: not started.** No `Expense`, `CostCentre`, `Budget`, `Employee`, `Currency`, GST return, e-invoice, banking or payroll code exists. Nothing in this document should be read as suggesting otherwise. (Phase 1 is code complete as of 8 Dec 2026 and unreleased — see below.)

**Not yet verified:** nothing has been applied to production. The three migrations are unapplied and the `roundOff` backfill is unrun, so every figure above is from static checks and local tests, never from live data.

## 1. Correcting the gap table

The doc's status column was derived "based on screenshot" and is wrong in five places. Verified against the schema and modules:

| Doc says Not Available | Actual state |
|---|---|
| Credit Notes | **Built, unused** — `CreditNote`, `CreditNoteItem`, `credit-notes` module, UI, tenant toggle. 0 rows live |
| Debit Notes | **Built, unused** — same shape. 0 rows live |
| Delivery Notes | **Built, unused** — `DeliveryChallan` + `challans` module. 0 rows live |
| E-Invoice (IRN & QR) | **Fields only** — `Invoice.irn / ackNo / ackDate` exist. No IRP integration |
| GST Management | **Partial** — `Tenant.gstin`, `Tenant.stateCode`, `Product.hsnCode`, flat `taxRate`. No tax split, no returns |

Confirmed genuinely absent — zero occurrences in `schema.prisma`: `Ledger`, `Journal`, `Expense`, `Warehouse`, `StockMovement`, `FiscalYear`, `Employee`, `Currency`, `AuditLog`, `CostCentre`, `Budget`.

So the document **overstates** the document-level gap and **badly understates** the foundation gap.

---

## 2. What the code actually does — verified, not inferred

Read: `invoices.service.ts` (848 lines), `purchases.service.ts` (558), `reports.service.ts` (519), `common/utils/document-number.util.ts`.

### 2.1 A live rounding bug — fix this first, it is cheap

`invoices.service.ts:321` and `:542`:
```ts
const totalAmount = Math.round(subTotal + taxAmount);
```
The grand total is rounded to the nearest rupee, but `subTotal` and `taxAmount` are stored **unrounded**. So on a stored invoice, `totalAmount != subTotal + taxAmount`.

The shared helper `computeDocumentTotals` (`document-number.util.ts:147`) does the opposite:
```ts
totalAmount: subTotal + taxAmount,   // no rounding
```

Consequences, all real:
- **Confirmed in production: 4 of 139 invoices** have `ABS(totalAmount - (subTotal + taxAmount)) > 0.004`.
- Converting a Sales Order or Quotation to an Invoice can change the total by up to 50 paise, because the two paths round differently.
- A Credit Note raised for the full value of an invoice will not net to zero.
- Under double-entry this difference has nowhere to go, so the engine **must** have a Round Off ledger and the rounding must happen in exactly one place.

Fix: round once, explicitly, in the shared helper; return the round-off delta as a field; post it to Round Off. Not a Phase 1 item — do it in week 1.

### 2.2 Totals logic is forked

`computeDocumentTotals` is used by 7 modules — quotations, sales-orders, purchase-orders, credit-notes, debit-notes, challans. **Invoices and purchases are the two holdouts**, each with an inline copy (`invoices.service.ts:282`, `:519`, `purchases.service.ts:216`). The two most important documents in the product use the least-shared code path. Consolidating them is a precondition for the engine, and is also what makes the rounding fix effective.

### 2.3 Quantities cannot be fractional

`document-number.util.ts:116`:
```ts
const qty = Math.max(1, Math.round(Number(item.qty ?? 1)));
```
Integer, floor of 1. Yet `Product.unit` defaults to `"PCS"` and advertises `KG`, `LTR`, `BOX`. You cannot bill 1.5 kg today. `qty Int` appears on 9 line-item models. This also blocks the doc's manufacturing/BOM ambitions outright.

### 2.4 Reports read documents, not a ledger

`reports.service.ts` aggregates `invoice`, `purchaseInvoice`, `payment`, `invoiceItem` with `findMany` and sums in JS — correct for a sales report, structurally incapable of producing a Trial Balance or Balance Sheet. Financial statements must read `JournalLine`. Both will coexist; keep the boundary explicit so nobody "improves" a statement by querying invoices.

### 2.5 There are effectively no tests on the money path

8 spec files exist, covering `auth`, `users`, `tenants`, `health`. **Zero tests on invoices, purchases, totals, tax or reports.** Phase 0 rewrites exactly that untested code. This is the single largest execution risk in the plan and the reason §5 puts a test fixture before the first posting.

### 2.6 `packages/billing-engine` is an empty directory

Not a stub — no `package.json`, no `src`. It is listed in `pnpm-workspace.yaml` via `packages/*`. Good news: the name is already reserved for exactly the right thing.

---

## 3. The four foundation blockers

These are not features. Each is a migration, and nothing in the document's Phases 1–4 is safe to start before they land.

### F1. Money is `Float` — 94 columns across 22 models
Double-entry requires `sum(debits) == sum(credits)` exactly. IEEE-754 doubles guarantee residuals, and a Trial Balance that does not tie is the first thing a CA tests.

**This is far cheaper than it looks, and only because the product is small.** Blast radius: 94 columns, 17 API files and 18 web files touching money fields, 30 `toFixed` call sites — against **139 invoices and 166 invoice items**. There is no phased backfill problem, no downtime window worth planning, no large-table rewrite. At this data volume it is a single migration plus a type sweep.

Target: `@db.Decimal(18,2)` for amounts, `(18,4)` for quantities, `(9,4)` for rates. Add a `Money` helper in `packages/billing-engine` and an ESLint rule banning bare `+ - * /` on amount-typed values. Note Prisma returns `Decimal` objects, so every `toFixed` and arithmetic site needs touching — that sweep, not the SQL, is the real work.

### F2. The tax model cannot produce a GST return
`InvoiceItem` carries one `taxRate` and one `taxAmount`. GSTR-1 needs, per line: taxable value, CGST/SGST/IGST/cess split, place-of-supply state code, supply type (B2B / B2C small / B2C large / export / nil / exempt), reverse-charge flag, HSN/SAC with UQC and quantity. None of it exists.

Add a per-line tax breakup plus document-level `placeOfSupply`, `supplyType`, `reverseCharge`, `isExport`. Intra- vs inter-state is derived once in the engine from `Tenant.stateCode` vs place of supply — never in the UI, never in a service.

### F3. Stock is a counter, not a ledger
`Product.stock Int`, mutated in place at `invoices.service.ts:315` via `{ stock: { decrement: qty } }`. No movement history means no valuation (FIFO or weighted average), no as-on-date stock, no batch or expiry, no warehouse, and inventory that cannot be tied to the Balance Sheet.

Note the existing `skipStockMovement` flag and its comment — the challan-then-invoice double-deduction it guards against is exactly the class of bug an append-only ledger eliminates structurally.

Add append-only `StockMovement` (document-sourced, signed quantity, rate, warehouse, optional batch/serial). `Product.stock` becomes a derived cache.

### F4. No fiscal year, no period lock, no audit trail
Documents are mutable and soft-deleted (`deletedAt`). Once a return is filed or books are closed, a posted document must not change silently. `AuditLog` does not exist.

Add `FiscalYear` with period close; posted journals immutable, corrections by reversal only; append-only `AuditLog` written by a Prisma middleware or Nest interceptor so coverage is automatic rather than per-module discipline.

---

## 4. The accounting engine

Build in `packages/billing-engine`, consumed by every API module. Non-negotiable properties:

- **One entry point.** `postDocument({ tenantId, sourceType, sourceId, lines })`. No module writes a journal row directly, ever.
- **Idempotent.** Unique on `(tenantId, sourceType, sourceId, revision)`. Re-posting never double-counts; it supersedes by reversal.
- **Balanced or rejected.** The engine refuses an unbalanced entry inside the same `$transaction` as the document write. The invoice and its journal commit together or neither does. The services already wrap writes in `prisma.$transaction`, so the seam exists.
- **Driven by a posting map, not `if`-chains.** Per-tenant configurable: sales, output CGST/SGST/IGST, **round off** (see §2.1), debtors, creditors, stock, COGS, cash/bank.
- **Reports read the ledger.** Statements from `JournalLine` only.
- **Backfill.** Replay the existing 139 invoices, 110 purchase invoices and 44 payments through the engine, plus a tenant-entered opening balance voucher. At this volume the backfill is minutes, and it doubles as the engine's best test.

Minimum models: `LedgerGroup`, `Ledger`, `Voucher`, `JournalEntry`, `JournalLine` (ledger, debit, credit, optional cost centre, optional party), `FiscalYear`, `PostingRule`.

---

## 5. Phasing and solo sizing

Estimates are **solo engineer weeks of focused work**, excluding support and sales. Apply your own availability factor — at 3 focused days a week, multiply by 1.7.

### Week 1 — Quick wins · **DONE, in production**
Round once in `computeDocumentTotals` and return the delta; migrate `invoices` and `purchases` onto the shared helper; backfill the mismatched invoices; add the first tests on the totals path.

Delivered on branch `fix/money-rounding-consolidation`:
- Rounding happens once, in `computeDocumentTotals`, for every document type. Lines round to paise; the grand total rounds to the rupee; the difference is returned as `roundOff`.
- `roundMoney` helper added (moves to `packages/billing-engine` in Phase 0).
- `invoices.service.ts` and `purchases.service.ts` migrated onto the shared helper — the last two holdouts. Zero inline tax maths remain anywhere in the API.
- `loadProductMap` replaces the per-line `findFirst` both services ran inside their write transaction (an N+1 removed as a side effect).
- `roundOff` column added to `invoices` and `purchase_invoices` (migration `20261205120000_add_round_off_to_invoices`, additive and defaulted), and persisted on create and update.
- 15 tests on the money path in `document-number.util.spec.ts` — the first tests this codebase has had on totals, tax or rounding. All assert the invariant `totalAmount === subTotal + taxAmount + roundOff`, including a sweep over 7 GST rates x 4 quantities x 5 awkward prices.
- `scripts/backfill-round-off.cjs`, dry-run by default, with a verification pass under `--apply`.

Typecheck clean. Test suite: 20 passed, 3 failed — the 3 failures are pre-existing DI errors in `auth.controller`, `auth.service` and `health.controller` on clean `develop`, unrelated to this change.

**Remaining:** run the backfill with `--apply` against production. Dry run confirms 4 invoices (INV-00001, 00065, 00075, 00080), largest difference 50 paise, net 70 paise; all 109 purchase invoices already reconcile. The backfill writes only `roundOff` — no customer-facing figure moves.

**Done when** `totalAmount == subTotal + taxAmount + roundOff` holds for all live invoices, asserted by the script's verification pass.

### Phase 0 — Foundations · ~3–4 weeks · **DONE, in production 7 Dec 2026**

| Item | Status |
|---|---|
| F1 Decimal migration | **Done** — 107 columns, 22 tables, applied locally and verified |
| Fractional quantities | **Done** — end to end, web and API |
| F2 Tax breakup model | **Done for invoices and purchases** — split computed on write by `billing-engine/gst.ts` (24 tests), backfill script rehearsed. Credit/debit notes and orders still need the columns |
| Golden-ledger fixture | **Done** — exact Trial Balance, P&L, Balance Sheet |
| Posting engine core | **Done but UNWIRED** — pure, tested; no Prisma models, `postDocument` never called |
| Migration verification + runbook | **Done** — two bugs found and fixed by running it |
| F3 `StockMovement` + `Warehouse` | **Done** — schema, migration, service, 34 tests; wired into invoices, purchases and the challan path |
| F4 `FiscalYear` + period lock | **Done** — wired into all ten document write paths plus both payment paths; 8 service tests. (The lock was previously called from *nowhere*, not "invoices only".) Inert until a tenant has a closed fiscal year |
| F4 `AuditLog` | **Done** — Prisma client extension, so coverage is automatic |
| `NumberSeries` | **Done, not yet seeded** — atomic allocator, 11 unit + 3 real-Postgres concurrency tests, all 10 numbering sites switched over. Live tenants stay on the legacy counters until `scripts/seed-number-series.cjs --apply` runs |
| Test suite | Green: 12/12 API suites (109 tests, +3 skipped integration), 7/7 engine suites (145 tests) |
| Local database | All 7 + 3 migrations applied; 5 new tables created; Decimal verification PASS (POST) |
| Production | **DEPLOYED 7 Dec 2026.** All 6 pending migrations applied to live Neon; verifier `RESULT: PASS (POST)` over 107 columns; 4 defective invoices fixed; GST heads backfilled on 250 documents; 221 number-series rows seeded for all 17 tenants. API live on `versions/manual-202612071534`. Web still on `manual-202612031552` (not required for Phase 0). |

### What is actually left in Phase 0

1. ~~**Convert the challan stock path** to the ledger (F3 stopped here).~~ **Done.** `moveStock` now calls `StockService.recordMovements` with `sourceType: 'DELIVERY_CHALLAN'`, and the create path was restructured so the movement follows the challan rather than preceding it. A fractional-quantity bug was fixed on the way: the challan path rounded `qty` to a whole number.
2. ~~**Wire the period lock** into purchases, credit notes, debit notes, challans, quotations and orders.~~ **Done.** (This entry previously said "currently invoices only", which was wrong: before this change `assertPeriodOpen` was called from nowhere at all — F4 left an unused import in `invoices.service.ts` and nothing more.) It is now called from every document write path: invoices (create / update / cancel), purchases (create / delete / vendor payment), credit notes, debit notes and challans (create / update / cancel), sales orders, purchase orders and quotations (create / update), and customer receipts in `payments.service.ts`. Three notes on the shape of it:
   - The guard sits in the `createWithin` funnel, not in `create`, so the convert-from paths (`createFromInvoice`, `createFromSalesOrder`, `createFromQuotation`, …) cannot bypass it.
   - An edit has **two** dates to answer for, and the easy one to miss is the second: moving a document *out* of a closed period changes that period's figures just as much as moving one in. `FiscalYearService.assertPeriodOpenForEdit` checks both ends, and skips the second query when the date is unchanged — covered by `fiscal-year.service.spec.ts` (8 tests).
   - `StockService` is deliberately **not** guarded. It is the ledger primitive; the guard belongs at the document boundary that calls it, and putting it in both would mean a stock reversal could be refused halfway through a document write. The one unguarded caller is `seedOpeningBalances`, which is an explicit admin action.
   - Quotations and orders post nothing to the ledger today, so locking them is a consistency choice rather than an accounting requirement — they draw from the same number counters and convert into documents that do post. Worth revisiting if it annoys users.
3. ~~**Build the NumberSeries allocator**~~ **Done.** `number-series.util.ts` does the allocation in one `UPDATE ... SET "nextNumber" = "nextNumber" + 1 ... RETURNING`, so Postgres's row lock serialises concurrent callers and there is no window between a read and a write because there is no read. `generateDocumentNumber` consults the series and falls back to the legacy tenant counters when a tenant has no row, which is what makes this deployable on its own: **all 17 live tenants stay on the old numbering until `scripts/seed-number-series.cjs` is run**, and it can be run one tenant at a time.
   - The race it replaces was real: every path read a counter, counted the rows, took the higher and wrote back, so two simultaneous requests got the same number and then raced on the insert. Proven fixed rather than asserted — `number-series.concurrency.spec.ts` fires 50 concurrent allocations at a real Postgres and requires 50 distinct consecutive numbers. It skips unless `NUMBER_SERIES_TEST_DATABASE_URL` names a throwaway database.
   - A latent 500 was fixed on the way: `invoices.service.ts` did `counter + 1` with **no collision check at all**, and `invoiceNumber` is unique per tenant — so a single bill imported or numbered by hand turned the next create into a constraint violation. All three invoice sites and the purchase site now go through the shared helper.
   - The seeder sets `nextNumber` to `max(tenant counter, highest number in use, row count) + 1`. The max is the point: on real data the counter and the documents disagree, and seeding from the counter alone reissues numbers that already exist. Rehearsed on a throwaway clone with that defect planted (counter 5, bills up to `INV-00099`) — it seeded 100, reported the discrepancy, and a second run was a no-op.
   - Gaps are accepted deliberately: a rolled-back transaction still consumes its number. A gap is cosmetic; two documents sharing a number is an accounting problem, and GST returns reject duplicates.
4. ~~**Compute the GST split on write**~~ **Done.** `packages/billing-engine/src/gst.ts` holds the statutory decisions, pure and tested (24 tests); `computeDocumentTotals` applies them per line; the invoice and purchase write paths store them.
   - The rounding rule is the part that matters. Half of 18.01 is 9.005, and rounding both halves gives 18.02 — a paisa the document does not have and a Trial Balance that does not tie. CGST is rounded and **SGST takes the remainder**, so `cgst + sgst + igst === taxAmount` exactly. Asserted over every paise value from 0 to 20.00, both intra- and inter-state.
   - `isInterState` defaults to false. This is deliberate and load-bearing: every live tenant is a local trader and every historic document is intra-state, so the default reproduces their existing figures instead of silently reclassifying them. `basis: 'UNKNOWN'` records when that was an assumption rather than a determination — "inter-state" and "we do not know where this went" otherwise look identical in the data, and a GSTR-1 generator must be able to refuse the unknown rows.
   - On a purchase the state codes go in the opposite slots: the place of supply is ours and the supplier is the other party. Backwards, this claims IGST credit on a local purchase, which GSTR-2B reconciliation surfaces months later.
   - `scripts/backfill-gst-split.cjs` fills the heads on historic documents, dry-run by default, deriving them from the stored `taxAmount` so no customer-facing figure moves. Rehearsed on a clone carrying all three real cases — local, out-of-state, and a walk-in with 18.01 of tax — giving 18/18, 0/0/36 and 9.01/9.00, each summing back exactly, with `subTotal`/`taxAmount`/`totalAmount` unchanged and a second run byte-identical.
   - **Still open:** only `invoices` and `purchase_invoices` have these columns. Credit notes, debit notes and the order documents need a migration before they can carry a split, and a credit note without one cannot be reported in GSTR-1.
5. ~~**Review both agents' code line by line.**~~ **Done.** F3's `stock.service.ts` and F4's audit extension were read in full. Findings: the audit trail had no tests at all, now covered by `audit-record.spec.ts` (14 tests) for redaction, credential-table exclusion and non-recursion; both agents had picked the same migration timestamp `20261206120000`, leaving apply order undefined — renumbered to `100000`/`110000` after verifying mutual independence; and `DocumentType` collided between `ledger.ts` and `number-series.ts`, so the latter is now `NumberedDocumentType` with the reason the two sets differ written down. One adversarial test I wrote turned out to be wrong rather than the code — `line()` already normalises sub-paise via `toAmount` — and was kept as a regression test.
6. ~~**Reconcile `deploy/web-new`** with git before any production deploy (risk R7).~~ **Done — reconciled, and the risk was not what it looked like.** `deploy/web-new` is a *stale snapshot behind* git, not unversioned work ahead of it: its newest source is 3 Dec against git's 5 Dec, and every one of the ~35 differing files is git-side improvement (the Decimal-as-string coercions and the fractional-quantity fixes). Nothing in it needs merging back.
   The only files present there and absent from git are the live branding and secrets, all of them excluded on purpose and documented as such in `apps/web/app/manifest.ts`: `public/icons/` (3 PWA icons), `app/icon.png`, `app/apple-icon.png`, `public/billcraft-logo.jpeg` and `.env.production`. **A deploy must therefore build from git and preserve those six paths rather than replacing the folder** — that, not a source merge, is the actual content of R7.
   The reconciliation did turn up one live bug, now fixed: `app/purchases/page.tsx` hardcoded `'BILLNOVA BUSINESS'` as the print fallback instead of reading `BRAND_NAME`, so a tenant with no business name set would have printed BillNova on the BillCraft site. The deploy copy said `BILLCRAFT` there, which is how the divergence was visible at all.

No user-visible features. Everything behind flags.

**Done when** a scripted fixture of documents produces an exactly-asserted Trial Balance, P&L and Balance Sheet (achieved); and a dry-run report shows pre- and post-migration totals identical per tenant for all 17 tenants (script written, not yet run against production).

### Production deploy record — 7 December 2026

Backup first, as always, but the backup that *looked* fine was not usable: a plain `pg_dump -Fc` of Neon carries Neon-only `pg_attver` column options, and restoring it into vanilla Postgres 18 failed on **every** `CREATE TABLE`, so it restored zero tables. A second plain-SQL dump with those lines stripped restored cleanly and was proved identical to live on every row count and money sum. **Keep both; only the stripped SQL one is restorable outside Neon.**

The verifier earned its keep by refusing to let the migration run: 6 columns held sub-paise values (worst 0.0032, ~0.09 total across the database) that `Decimal(18,2)` would have rounded *silently*. Those were recorded to `~/Desktop/billcraft-db-backups/phase0-subpaise-rounding-record-*.txt` and then rounded in one explicit, counted statement (12 + 13 + 4 rows), so the migration's ALTER had nothing left to round. Two kinds were in there: real 4-decimal tax arithmetic, and pure float drift like `926.8199999999999` that rounding simply *fixes*.

Row counts came through identical. The only figures that moved were the two intended ones: `927457.2999999999 → 927457.30` and the recorded 0.0086 of sub-paise.

**The outage, and the lesson.** Minutes after the symlink switch, `/invoices` returned "Internal server error" — `cached plan must not change result type`. Live uses Neon's **pooled** endpoint, and the Postgres backends behind pgbouncer held prepared-statement plans built against the old `Float` types. Restarting the API does not clear them. The fix is `pg_terminate_backend` on every backend via the **direct** endpoint, then restart. **Any future type-changing migration must end with that step, before anyone opens the site.** Recorded in memory as `neon-type-migration-cached-plan`.

Two smaller things the live run exposed: the GST backfill skipped soft-deleted documents, leaving a restorable bill with a `taxAmount` and zero heads (script fixed to include them); and the API had never shipped `@billnova/billing-engine`, which resolves to TypeScript source in the repo and had to be compiled and installed as a real package in the server's `node_modules`.

Rollback, if ever needed: API `versions/manual-202612011502` (also in `~/last-api-rollback.txt`).

**Open decision carried into Phase 1 — resolved by gating, not by answering:** the Chart of Accounts in `packages/billing-engine/src/chart-of-accounts.ts` is engineer-written and still not CA-reviewed. Two questions change the schema:
1. Debtors and creditors as control ledgers with a party dimension (current choice), or a ledger per party as TallyPrime does.
2. Input CGST/SGST/IGST under Current Assets (current choice), or under Duties & Taxes alongside the output taxes as Tally does. This changes the asset/liability split on the Balance Sheet, though not the net or the profit.

Phase 1 was built on the current choices rather than waiting, because the wait had no end date and `Tenant.accountingEnabled` makes the gamble cheap: the ledger accumulates for every tenant, but no tenant is shown a statement derived from the chart until someone switches them on. If the CA overturns question 1 the cost is a migration and a re-run of the backfill, both of which are now rehearsed. The full list grew from two questions to six while the chart was being written; all six are recorded at the foot of `chart-of-accounts.ts`, and only question 1 above (Q4 there) touches the schema.

### Phase 1 — Core accounting · ~10–14 weeks · **CLOSED 9 Dec 2026 — on dev, production deploy carried forward**

Scope as planned: seeded default Indian Chart of Accounts; Ledger Groups and Accounts; engine wired into Invoice, Purchase, Payment, CreditNote, DebitNote; Journal, Contra, Receipt and Payment vouchers; Day Book; General Ledger; Trial Balance; P&L; Balance Sheet; backfill and opening balances.

| Item | Status |
|---|---|
| Ledger schema | **Done** — `LedgerGroup`, `Ledger`, `Voucher`, `JournalEntry`, `JournalLine`, `PostingRule` + `Tenant.accountingEnabled`, migration `20261207130000_ledger` |
| Seeded Indian Chart of Accounts | **Done** — `billing-engine/chart-of-accounts.ts`, seeded per tenant on first use by `ChartOfAccountsService.ensureSeeded` |
| Engine wired into documents | **Done** — all five post through `PostingService`: invoices, purchases, payments, credit notes, debit notes, including reversal on cancel and repost on edit |
| Manual vouchers | **Done** — Journal, Contra, Receipt, Payment; no edit, reversal only (`VouchersService`) |
| Opening balances | **Done** — `setOpeningBalances`, with a suspense ledger for the difference |
| Statements | **Done** — Day Book, General Ledger, Trial Balance, P&L, Balance Sheet, plus party balances for the control-ledger view |
| API surface | **Done** — `AccountingController`, ADMIN-only, every statement route gated on `accountingEnabled` (default false) |
| Backfill | **Done and rehearsed on real production data** — see the record below |
| Test suite | Green: 8/8 engine suites (175 tests), 14/15 API suites (163 tests). The ledger's 54 integration tests need a real Postgres and are skipped without `LEDGER_TEST_DATABASE_URL` |
| Dev | **Deployed and verified 8–9 Dec 2026** — see the record below. API `dev-202612082035`, web `dev-202612091922`, ledger migration applied to the Neon `dev` branch, backfill run with `--apply`, one tenant switched on |
| Production | **Not deployed.** Live is still Phase 0: API `manual-202612071534`, web `manual-202612031552`. The ledger migration has not been applied to prod `main` |

**Posting is deliberately ungated while statements are gated.** The ledger builds for every tenant from the day this ships, so the data is real and the backfill is a real backfill, but nobody reads a Balance Sheet off an un-reviewed chart of accounts until `accountingEnabled` is switched on for them. That flag is the whole mitigation for R6 and it defaults to false.

#### Backfill rehearsal — 8 December 2026

Rehearsed end to end on a throwaway Postgres 18 restored from the 7 December production backup (`neon-before-phase0-202612072045.sql`, the stripped-SQL one — the `-Fc` dump still does not restore outside Neon). Restore was clean, zero errors: 17 tenants, 142 invoices, 110 purchase bills, 45 payments. All 8 pending migrations applied, then the round-off and GST-split backfills, then the ledger backfill — the same sequence a production release would run.

The round-off backfill reproduced the live finding exactly: the same 4 invoices, 50/20/20/−20 paise. The GST backfill filled 252 documents, 182 of them assumed intra-state for want of a state code.

The ledger backfill posted **255 journal entries over 14 tenants, and the Trial Balance ties for every one.** Read back out of `journal_lines`, debits equal credits for every tenant. A second `--apply` run was byte-identical — 735 lines, same total — so idempotency on `(tenantId, sourceType, sourceId, revision)` holds against real data and not only against the fixture. Running the real `LedgerReportsService` over the result, every tenant's Trial Balance ties **and** every tenant's Balance Sheet balances.

Three things the rehearsal changed or exposed:

1. **A zero-value document is now a skip, not a failure.** Live data carries `asd212`, a RECEIVED purchase bill with one item and a zero total — somebody testing the form in production. The engine rightly refuses to post it, because a journal entry of zero debits and zero credits is noise in the Day Book, but *refusing is not failing*. Reported as a failure it would have made every future run of the script report "1 failed" forever, and an operator who sees a permanent failure count stops reading the failure list — which is precisely when the real one slips past. The backfill now classifies and counts these separately.

2. **The verification table's columns were renamed, because the two checks do not agree and should not.** The per-tenant table is a Trial Balance and *nets* each ledger; the verification pass is a gross footing and sums every line as written. Gross is always larger, and on real data much larger — `care32diamonds` nets 44,500.00 and foots 73,500.00. Both tie, for different reasons, which is why both are worth running: netting proves the statement balances, footing proves no line lost scale on the way into Postgres. Labelling both "debit" made the gap read as the backfill inventing money, which is how I first misread it.

3. **The finding that matters, and it is for the CA: the Balance Sheet carries no stock.** Purchases post straight to the `PURCHASES` expense head and nothing posts to `STOCK_IN_HAND`, because no valuation method has been chosen (question Q5 below, blocked on F3). On a trader with real purchases the effect is dramatic rather than subtle: `tourist-leader` shows `PURCHASES` of 24.5 lakh against `SALES` of 16,277 and so a P&L loss of **−24.3 lakh**, with no inventory asset anywhere on the Balance Sheet. `the-digital-dyno-1` shows −1.03 lakh the same way.

   Everything ties and balances — this is arithmetically correct and internally consistent, and the Balance Sheet does balance once the loss is carried in. It is also the **first thing a practising CA will reject**, and no amount of tying will satisfy them, because a purchase that has not been sold is an asset and not an expense. Phase 1 therefore *cannot* reach its own "done when" on a stock-carrying tenant until closing stock exists. Two ways out, and the choice is an accounting decision rather than an engineering one: either pick a valuation method now and pull the F3 valuation work forward out of Phase 3, or have the tenant post a manual closing-stock journal at period end, which is what a Tally user does today and which the manual voucher already supports. **Resolve this before booking CA time** — a review that opens on a 24-lakh phantom loss will not get as far as the parts that are right.

**Done when** a practising CA signs off that Trial Balance ties and the Balance Sheet balances for three real tenants. **Not met yet**, and now blocked on the closing-stock question above rather than on code.

#### What is left in Phase 1

1. **Decide closing stock** (above). Blocks CA sign-off.
2. **Answer the six chart-of-accounts questions** written down at the foot of `chart-of-accounts.ts` — Q4 (control ledger with a party dimension, as built, versus a ledger per party as Tally does) is the expensive one, because it is the only one that changes the schema. The other five change presentation only.
3. ~~**No UI exists.**~~ **Done, on dev.** `/accounting` carries the six statements behind one shared period control (Trial Balance, P&L, Balance Sheet, Day Book, party balances, chart of accounts), `/accounting/ledger/[code]` is the General Ledger every figure drills into, and `/accounting/vouchers` raises and reverses the four manual types. CSV export on each. Three notes on the shape of it:
   - The voucher form refuses to submit unless debits equal credits, compared in integer paise. The engine refuses an unbalanced entry anyway, in the same transaction as the write, so this is not the safety net — it is there so the user finds out while still looking at the figures rather than after a failed save.
   - The P&L shows the R9 closing-stock caveat inline whenever `PURCHASES` carries a balance, naming the amount. A user reading a 24-lakh loss with no explanation would reasonably conclude the software is broken; it is cheaper to say so on the statement than to field the call.
   - Nav and pages are gated on `accountingEnabled` **and** `role === 'ADMIN'`, checked ahead of the Super Admin pass-through in `SidebarLayout`. `RolesGuard` does not let `SUPER_ADMIN` through an `@Roles(ADMIN)` route, so showing a Super Admin these links would have handed them a 403 on every click.

   Wiring the flag turned out to be most of the work: `accountingEnabled` had to be added to all three tenant payloads in `auth.service.ts` (register, login, `/auth/me`), to the web `authStore` type, to the admin DTO and service so a Super Admin can switch it on, and to both the admin and manage-business flag lists. Without the login payload the flag reads as `undefined`, which for an opt-in feature means off, so the module would have been invisible however the database was set.
4. ~~**Deploy.**~~ **Done on dev; production still to go.** The ledger migration is additive and `accountingEnabled` defaults to false, so the release is low-risk — and `20261207130000_ledger` adds columns rather than changing types, so the pgbouncer cached-plan trap that caused the 7 December outage does not apply. Run the backfill with `--apply` after the deploy, not before. For production the two deploy defects found on the dev release (R7 and R10) must stay fixed: sync `apps/web` into `deploy/web-new` before building, and let `scripts/deploy.sh` regenerate the Prisma client on the server.

#### Dev deploy record — 8–9 December 2026

Phase 1 is released to `dev.billcrafts.com` / `api-dev.billcrafts.com` against the Neon `dev` branch. Verified by inspection on 9 Dec, not assumed from a deploy log — the 7 Dec lesson was that a "completed" deploy can serve a dead module.

| Checked | Result |
|---|---|
| Migrations on Neon `dev` | `20261207130000_ledger` and `20261207120000_gst_heads_on_remaining_documents` both applied 8 Dec 14:18, no `rolled_back_at` |
| Ledger tables | All five present: `ledger_groups`, `ledgers`, `vouchers`, `journal_entries`, `journal_lines` |
| Backfill, run with `--apply` | 259 journal entries, 746 journal lines, 259 vouchers, 180 ledgers, over 9 tenants |
| Trial Balance | **Gross footing ties for all 9 tenants** — debits equal credits exactly, including the two large ones (25,15,603.74 and 3,89,147.40) |
| API | `dist/modules/accounting/` present on `dev-202612082035`; `/api/v1/accounting/trial-balance` answers **401, not 404**, so the controller is registered and the gate works; `/api/v1/health` 200; stderr clean |
| Web | `dev-202612091922`, which is commit `16154c2e`; `/accounting`, `/accounting/vouchers` and `/accounting/ledger/[code]` all 200, build carries `.next/server/app/accounting/`; stderr clean |
| Flag | `accountingEnabled` true for `irfan-trading-co` only; the other 16 tenants false |

Two notes on what this does and does not prove:

1. **The 401 is the check that matters, not the 200.** A missing module and a gated module both look like "no data" from the UI; only the status code distinguishes "the route exists and refused me" from "the route was never built". This is exactly how R10 hid — `/health` stayed 200 while every accounting query threw.

2. **Dev is not a like-for-like proof of the production backfill.** Dev gives 259 entries / 746 lines over 9 tenants; the 8 Dec rehearsal on the restored production backup gave 255 / 735 over 14. The gap is expected — the `dev` branch was cut on 7 Dec from different data than the backup clone — but it means the rehearsal, not this dev release, remains the evidence for what the production run will do. Re-rehearse against a fresh backup if production slips much past the current data.

#### Phase 1 closed — 9 December 2026

Closed deliberately with three items open, because none of them is code and none of them blocks Phase 2:

| Carried forward | Where it now lives |
|---|---|
| **Production deploy** | Phase 1 is on dev only; live is still Phase 0. Carried forward as its own release task, to be run flag-off with a fresh stripped-SQL backup and the backfill `--apply` after. Phase 2 must not assume the ledger is live in production |
| **Closing stock (R9)** | Still undecided. Blocks CA sign-off, not Phase 2. The P&L states the caveat inline so no user reads an unexplained loss |
| **CA sign-off on three tenants** | Phase 1's stated "done when", unmet. `accountingEnabled` is false for all but `irfan-trading-co`, so nothing un-reviewed reaches a tenant |

**The decision point below was considered and passed deliberately, not skipped.** The §7/R2 gate asked whether Phase 1 moved activation before Phase 2 begins — that cannot be answered yet, because Phase 1 is not in production and no tenant has billed a month on it. Phase 2 is therefore being started on the product bet rather than on the activation signal, with the risk accepted rather than retired. R2 stands, and the 30-day active-biller count (5 at the last reading) is still the number that decides whether Phases 3–4 are ever worth starting.

> **Decision point. Considered 9 Dec 2026; Phase 2 started with R2 open. Re-read §7 before Phase 3.**

### Phase 2 — Indian taxation · ~12–16 weeks · **CODE COMPLETE 12 Dec 2026, TESTED ON DEV; one exit gate open (the offline utility run); e-invoice, e-way bill and TDS/TCS deliberately deferred**

**Workstream 1, in progress: GST configuration, HSN/SAC master, rate-slab registers.** Chosen as the first piece because everything else in the phase reads from it, and because the rate-slab registers are the readable intermediate that makes a return's figures checkable by hand before any portal schema is involved.

The schema is further along than this plan first said, and the data is further behind. **Phase 0 already added `hsnCode` and `uqc` to every document line table** — an earlier draft of this section claimed there was "no UQC anywhere", which was wrong; the columns exist on all eight line models. What does not exist is a master, any validation, or the data itself. Measured on the dev branch, 9 Dec:

| Field | State |
|---|---|
| `invoice_items.hsnCode` | 162 of 174 lines empty |
| `invoice_items.uqc` | **171 of 174 lines empty** |
| `products.hsnCode` | **46 of 46 empty — every product, no exceptions** |
| `Tenant.gstin` / `stateCode` | 6 of 17 tenants have them |
| `Customer.stateCode` | **0 of 49 customers have one** (11 have a GSTIN) |
| `taxRate` on lines | 5%, 0% and 18% as expected — plus **10% and 2%, which are not GST slabs** |

Three things follow, and they reorder the work:

1. **`Customer.stateCode` at zero is the real blocker, not the HSN master.** It is the reason Phase 0's split records `basis: 'UNKNOWN'` on 182 of 252 documents: with no state code there is no place of supply, so intra- vs inter-state cannot be determined and a GSTR-1 generator must refuse the row rather than guess. A perfect HSN master on top of 182 undetermined documents still produces no return. Capture and backfill this first.

2. **The empty columns are a migration problem, not a form problem.** Every product lacking an HSN code means the master cannot be populated by validation alone — a tenant with 46 products will not fill them in because a new field appeared. The master needs a seeded HSN/SAC list to pick from, and the UQC needs to derive from `Product.unit`, which is already clean: only five values in use (PCS, KG, LTR, BOX, MTR), all of which map to a statutory UQC. That mapping is a day's work and fills 171 lines without asking anyone anything.

3. **The 10% and 2% lines are a data-quality finding to settle before any register is built.** Two lines carry rates that no GST slab allows. A rate-slab register will either hide them or show a slab that does not exist; both are wrong. Decide whether they are test data to correct or a real rate entered by hand, and constrain the field afterwards.

**Order of work, therefore:** customer/tenant GST capture and state-code backfill → UQC derivation from `Product.unit` → seeded HSN/SAC master with validation → rate-slab registers. GSTR-1 after all four, not before.

| Workstream 1 task | Status |
|---|---|
| State master in the engine | **Done** — `billing-engine/src/states.ts`, 38 allotted codes, `checkGstin`, 27 tests |
| Capture on every party write path | **Done** — one shared `resolvePartyGst`, 19 tests. Four paths disagreed; three were wrong |
| State picker on the customer form | **Done** — derives from the GSTIN as it is typed |
| Backfill existing parties | **Done, applied on dev** — 9 filled, 4 unparseable GSTINs reported, 84 parties without a GSTIN, 0 conflicts, second run a no-op |
| UQC derivation from `Product.unit` | **Done** — `uqc.ts`, 19 tests; backfill applied on dev (174 filled, 1 corrected, 0 unmapped) |
| HSN/SAC master and validation | **Done** — `hsn.ts` (27 tests) + `product-gst.util.ts` (15 tests), wired into the product write path |
| Rate-slab register and HSN summary | **Done** — `registers.ts` (18 tests), served by `GET /gst/registers/{outward,inward}` |
| Decide the 10% and 2% lines | Open — the register now **flags** them rather than hiding them, so the decision is visible rather than urgent |
| HSN picker on the product form | Not started — API validates, the form has no picker |
| Register UI | Not started — API only |

**The capture bug was wider than the measurement suggested.** Four write paths touched these fields and only one was right. `customers.service` wrote `gstin` and never wrote `stateCode` at all, which is the 0-of-49. `createVendor` derived the code as `gstin.slice(0, 2)` with no validation, so a malformed GSTIN stored two arbitrary characters as a state. The vendor created inline from a purchase bill wrote the GSTIN and skipped the state code, reproducing the customers bug on the vendor side. Only `business.service`, for the tenant's own profile, did it properly — via a GSTIN verification call that already exists and that Phase 2's GSTIN validation should reuse rather than replace.

Two decisions worth recording because a later change will want to undo them:

1. **`checkGstin` validates shape and the state master, deliberately not the check digit.** The 15th character is a mod-36 checksum; rejecting on it would refuse a GSTIN a user has read correctly off a supplier's invoice if our own character table is wrong, and a refused real GSTIN is a worse failure than an accepted fake one when the portal will check it anyway. A test asserts a bad check digit is *accepted*, so the decision has to be argued with rather than quietly "fixed".

2. **The backfill derives from the GSTIN only, never from an address, and never recomputes a document.** 84 of 97 parties have no GSTIN and are reported rather than guessed at — a walk-in retail customer has no state code and needs none until someone records where the goods went. Recomputing historic splits against newly-known state codes is a separate script and a separate decision, because turning a CGST/SGST document into an IGST one changes a figure a customer has already been given.

**Three more defects found while building the masters, each of the same shape — a column that existed and was filled wrongly or not at all:**

1. **`KG` is not a UQC; `KGS` is.** `computeDocumentTotals` passed `Product.unit` straight through as the line's UQC, so every kilogram line carried a code the portal's HSN summary rejects. Four live products use KG. Of the five units in use across 46 products, three are valid codes by luck of spelling and two are not. An existing test asserted `uqc === 'KG'`, which pinned the bug rather than the behaviour.

2. **`hsnCode` was stored unvalidated**, so `61` (a chapter, not reportable) and `6109abc` would sit in the column until a return was generated months later and rejected with no clue why. Validation is now strict on content and still lenient on absence — mandatory would have broken every product edit on day one for tenants who have never been asked for an HSN code.

3. **The place-of-supply `basis` is computed on every document write and thrown away.** Only `placeOfSupply`, `isInterState` and `isExport` are stored, so the determination a GSTR-1 generator most needs is not persisted. It is recoverable exactly — the engine returns a null place of supply precisely when it could not determine one — so the register reconstructs it rather than forcing a migration. **Worth persisting properly later:** a stored value cannot drift from the rule that produced it, and a reconstruction can.

**The registers, run against the busiest live tenant on dev** (93 invoices, 100 lines): 0% ₹34,910.53 · 5% ₹60,760.00 · 18% ₹1,88,000.00 · **10% ₹2,000.00 flagged as not a GST slab** · 3 lines with an undetermined place of supply (₹2,400.53) · **2 HSN rows unfilable for want of a code (₹86,570.53)** · and the two reports tie exactly on taxable value and tax, which is the invariant worth keeping: if they ever disagree, one of them is dropping rows.

A non-statutory slab is **flagged and kept in the totals** rather than excluded. It is money that was really collected, so dropping it would make the register disagree with the books — and hiding it is precisely how 10% reaches a return.

Scope as planned: GST configuration per tenant; HSN/SAC master with UQC; rate-slab registers; GSTR-1 and GSTR-3B as portal-schema JSON plus Excel; GSTR-2A/2B import and reconciliation; ITC tracking; TDS/TCS. **E-Invoice and E-Way Bill last** — they need a GSP/IRP provider, credential storage, idempotent IRN generation with retry, and cancellation windows. Build them as an outbound adapter with a sandbox stub so vendor onboarding never blocks the rest.
**Done when** a GSTR-1 JSON generated from real tenant data is accepted by the portal's offline validation utility without manual edit. **Code complete; the utility run is yours to make** — it is a desktop tool run against a real GSTIN, and no amount of schema-matching here substitutes for it.

#### What was built, 9–12 December 2026

| Piece | State |
|---|---|
| State master and place-of-supply capture | **Done** — `states.ts` (27 tests), one shared `resolvePartyGst` (19 tests), customer form picker, backfill applied on dev |
| UQC master | **Done** — `uqc.ts` (19 tests); found and fixed `KG`-for-`KGS`; 175 lines backfilled on dev |
| HSN/SAC master, digit rule, validation | **Done** — `hsn.ts` (27 tests) + `product-gst.util.ts` (15 tests) |
| Rate-slab register and HSN summary | **Done** — `registers.ts` (18 tests), `GET /gst/registers/{outward,inward}` |
| Tenant GST configuration | **Done** — turnover, filing frequency, composition scheme, e-invoice flag; migration `20261212100000` |
| `placeOfSupplyBasis` persisted on all 8 document types | **Done** — migration + all write paths + backfill (184 written, 76 genuinely unknowable, 1 conflict found) |
| **GSTR-1** | **Done** — `gstr1.ts` (27 tests), tables + portal JSON, `GET /gst/gstr1` and `/gst/gstr1/json` |
| **GSTR-3B** | **Done** — `gstr3b.ts` (14 tests), built *from* the GSTR-1 so the two cannot drift |
| **GSTR-2B reconciliation** | **Done** — `gstr2b.ts` (18 tests), four outcomes, credit-at-risk, defensive portal parser |
| ITC tracking | **Partial** — totalled and netted in 3B; no eligibility field, so table 4(B) reads zero and says so |
| E-Invoice, E-Way Bill, TDS/TCS | **Deferred. See the decision below.** |
| Returns and register UI | **Done** — `/gst` with four tabs (sales register, purchase register, GSTR-1, GSTR-3B), CSV export, every exclusion shown with its reason |
| Product form HSN picker | **Done** — a datalist, not a select, because the real directory is stale within weeks of shipping |

GSTR-1 run end to end against `irfan-trading-co` on dev, 93 invoices: 63 B2B invoices over 2 counterparties, 3 consolidated B2CS rows, ₹2,81,270.00 taxable, ₹18,389.00 each of CGST and SGST — and **4 documents excluded with a reason each**, 3 for an undeterminable place of supply and 1 carrying 10%. The HSN summary flags 2 unfilable rows worth ₹82,170.00.

#### Decision: E-Invoice, E-Way Bill and TDS/TCS are deferred, not forgotten

Taken as tech lead on 12 December 2026, against the live numbers rather than the feature list.

| Obligation | Threshold | Largest live tenant | Gap |
|---|---|---|---|
| E-Invoice (IRN & QR) | ₹5 crore turnover | ₹4.14 lakh (`makki`, all time) | **~120× below** |
| TCS under 206C(1H) | ₹50 lakh from one buyer | ₹4.14 lakh total, all buyers | **~12× below** |
| E-Way Bill | ₹50,000 per consignment | Occasionally possible | Needs the same GSP integration as e-invoice |

**Not one current tenant is within an order of magnitude of any of these thresholds.** Building them now would mean shipping an IRP integration, credential storage, idempotent IRN generation with retry, and cancellation windows — weeks of work with a vendor contract attached — for an obligation no tenant has.

That is precisely the mistake §0 of this document identified and that the live data proved: Credit Notes, Debit Notes and Delivery Challans are fully built, flagged and shipped, and have **never been used once**. Doing it again, with a paid external dependency this time, would be choosing to repeat a known error.

**What is done instead:** the adapter boundary is designed and the configuration exists (`Tenant.eInvoiceEnabled`, already in the schema), so the integration slots in without touching the return code. **The triggers are explicit** — start GSP/IRP procurement when any tenant's trailing-twelve-month turnover passes ₹3 crore, which gives roughly two quarters of headroom before the ₹5 crore obligation bites, and build TCS when any single buyer passes ₹35 lakh. Procurement is the long lead time, not the code, which is why the trigger is deliberately early.

**What this means for "Phase 2 complete":** the returns an actual BillCrafts tenant must file — GSTR-1, GSTR-3B, and the 2B reconciliation that decides their credit — are built and tested. The returns none of them is liable for are not. That is the honest reading, and it is a smaller claim than "Phase 2 done".

#### A regression caught before it shipped

The product form has always offered `SQIN`, `RFT` and `RMTR`, and the first version of the product validation **threw** on a unit with no statutory UQC — which would have made three units the UI itself offers unsaveable. There is no UQC for square inches or for feet-based length, and mapping `RFT` to `MTR` would misstate quantity on a return (feet are not metres). It now warns and saves, and the refusal happens where it belongs: the line's UQC comes out null, the HSN summary flags the row, and GSTR-1 reports it rather than filing a wrong unit. A test pins the behaviour with the reasoning next to it. `SQMTR` turned out to have a real mapping and is now aliased to `SQM`.

The general lesson, and it is the third time this phase: **the schema and the UI already disagreed with each other, and the validation found it.** Every defect in Phase 2 so far has been of that shape rather than a missing feature.

#### Dev deploy record — 12 December 2026

Deployed to `dev.billcrafts.com` / `api-dev.billcrafts.com` as `dev-202612121828`, both apps. Verified by inspection, not by the deploy log:

| Checked | Result |
|---|---|
| Migration | `20261212100000_gst_config_and_place_of_supply_basis` applied to the Neon `dev` branch |
| Backfills | Place-of-supply basis (184 written, 76 unknowable, 1 conflict) and UQC (174 filled, 1 corrected) applied, both idempotent on a second run |
| Web | `/gst` 200; `.next/server/app/gst` present in the shipped build |
| API | `dist/modules/gst/` present; `/gst/registers/outward`, `/gst/gstr1`, `/gst/gstr3b`, `/gst/gstr1/json` and `POST /gst/gstr2b/reconcile` all answer **401, not 404** — registered and gated |
| Logs | API stderr clean; Prisma client regenerated on the server by the deploy |

**R7 is now closed in code rather than in prose.** `scripts/deploy.sh` syncs `apps/web` into `deploy/web-new` before building, preserving the six live-only paths, and then *verifies* that every `.ts`/`.tsx` under `apps/web/app` reached the build folder — dying before the build if any did not. This deploy proved the point: the folder was missing `app/gst`, `gstStates.ts` and `hsnSuggestions.ts` entirely, so the Phase 2 UI would have shipped as 404s in exactly the way the Phase 1 UI did on 8 December. A manual step written down in a document is the same as no step at all.

#### What remains before a tenant can use any of this

1. ~~**Deploy to dev.**~~ **Done, 12 Dec 2026.** Production is a separate decision; the current plan is one combined Phase 1 + Phase 2 go-live.
2. **The 76 undeterminable documents.** They have no place of supply and no GSTIN to derive one from. A return refuses them, correctly. Making them filable needs someone to record where those supplies went — a data task for the tenant, not a code task.
3. **The 10% and 2% rate lines.** The register flags them and GSTR-1 excludes the document carrying one. Someone must decide whether they are test data to correct.
4. **ITC eligibility.** Needs a field on the purchase line and a UI to set it before table 4(B) can be anything but zero.

#### End-to-end test on dev — 12 December 2026

Both phases exercised against a tenant created for the purpose (fresh, accounting-enabled, GSTIN `27AAPFU0939F1ZV`, state 27), rather than by inspecting routes. **The test found a blocking defect that inspection had missed**, which is the argument for running it.

**The first invoice of every accounting-enabled tenant was being lost.** `POST /invoices` returned 500 on a fresh tenant. `P2028`: the transaction expired at 5854 ms against Prisma's 5000 ms default. Three causes, all fixed in `9a791361`:

1. **The chart of accounts was seeded inside the document's transaction.** `ensureSeeded` runs on the posting path so a tenant gets its chart the first time it bills, and it was handed the caller's `tx` — putting 40 inserts in the middle of saving an invoice. It now writes on its own connection. Committing the chart separately is not a compromise: the chart is tenant master data, idempotent and additive, and if the document then rolls back the tenant holds a correct chart, which is what the retry wants.
2. **The seed made one round trip per row.** Groups must go in parents-first, but groups *within* a level need not, so each level is now one `createMany` plus one read of the ids — about 40 round trips become 7. `skipDuplicates` makes two concurrent seeds of the same tenant harmless rather than a unique violation.
3. **The 5 s ceiling was too low regardless.** The API is on Hostinger and the database is Neon behind a pooler, so every statement in a transaction pays a real round trip, and a document save is a long sequence of them — measured at 3–4 s on dev with no seeding involved. It was fitting inside the default with no margin. Raised to 20 s in `PrismaService`.

**Why this lost the invoice and not merely the ledger entry, which is the part worth remembering:** P2028 aborts the transaction, not the statement. By the time `postDocumentSoftly` caught the error — the function whose entire purpose is to let a posting failure pass *without* losing the document — the transaction it would have committed the document in was already dead. A slow ledger write took the invoice with it. A soft-failure path is only soft if the failure it catches leaves the transaction usable.

| Checked | Result |
|---|---|
| First-ever invoice on a fresh tenant | **201 in 5.97 s** — above the old ceiling, so this is the request that used to fail. Later invoices 2.5 s |
| GST split | intra 27→27 → CGST 180 + SGST 180; inter 27→29 → IGST 540 |
| Place-of-supply basis | `STATES_MATCH`, `STATES_DIFFER`, `UNKNOWN` all stored correctly, including on inward bills |
| State derivation | customer and vendor GSTIN → 29; explicit → 27; absent → null |
| UQC | product `KG` → line `KGS`, end to end |
| Trial balance | **ties** — debtors ₹7,080 = sales ₹6,000 + tax ₹1,080 |
| Balance sheet | `difference 0`, `balances true`; assets ₹7,080 = liabilities ₹1,080 + profit ₹6,000 |
| Outward register | ₹6,000 taxable, *and* separately names the ₹1,000 it cannot determine |
| GSTR-1 | ₹5,000 — refuses the undeterminable invoice by number with a readable reason. **Register and return reconcile to the rupee**, which is the invariant worth keeping |
| GSTR-3B | derived from the GSTR-1; propagates `basedOnCompleteGstr1: false` and `excludedFromGstr1: 1` |
| Portal JSON | `fp 122026`, `idt` dd-mm-yyyy, b2b grouped by `ctin`, `itms`/`itm_det` |
| GSTR-2B | all four outcomes produced; **`SUP/002` matched `SUP-002`**, so the separator-stripping key works; credit-at-risk ₹90, unclaimed ₹720 |
| `/gst` UI | 200, and the page's code is in the shipped JS chunk — R7 holding |

A second trap found in passing: **`packages/database/src/generated` is 27 committed, stale Prisma-client files that nothing imports.** A test script written against it typechecked happily against a client that had never heard of `accountingEnabled`. That is R10 with a loaded gun left in the repo, and it should be deleted.

**Why Phase 2 is not being called "complete" outright.** Its own exit criterion is a GSTR-1 accepted by the portal's offline validation utility without manual edit. That is a desktop tool run against a real GSTIN and it remains **yours to run**. The gate is independent of Phase 3's scope, so Phase 3 opens rather than waiting on it — but it is recorded as open, not quietly closed.

### Phase 3 — Banking, inventory depth, expenses · ~16–20 weeks

#### Measured baseline, 12 December 2026 — read this before believing the scope below

Phase 2's most repeated lesson was that **this document has been wrong about what already exists**, in one direction: it claimed "no UQC anywhere" when all eight line tables had the columns. So Phase 3 was opened by measuring rather than by trusting the paragraph that follows. It was wrong again, the same way.

**Already built, mostly by Phase 0, and listed below as though it were not:**

| Phase 3 item | Actual state |
|---|---|
| Warehouses | **Done** — CRUD at `/stock/warehouses`, with per-warehouse quantity derived from the movements. A warehouse that still holds stock cannot be deleted. Deliberately *not* given its own ledger, unlike a bank account: stock in two godowns is one Stock-in-Hand figure, and splitting it would invite reconciling halves against a single physical total |
| Batch, expiry, serial tracking | **Done** — `Product.trackingMode` (NONE/BATCH/SERIAL) and `tracksExpiry` decide what each line must carry; the five line-item tables gained `warehouseId`, `batchNumber`, `serialNumber`, `expiryDate`, and every document now passes them to the movement. A batch-tracked line with no batch is **refused**, not warned: the information exists only while someone is looking at the goods |
| Stock valuation | **Done** — `valueStock` does FIFO layers and weighted average, at `/stock/valuation`. Values at cost and never at selling price: an outward movement carries what it sold for, and taking that would write stock up to its margin |
| Stock transfers and adjustments | **Done** — one `StockDocument` covering TRANSFER, ADJUSTMENT and JOURNAL. A transfer is value-neutral by construction (see below). An adjustment with no reason is refused. None of them posts to the money ledger yet, and `postedAt` is there for the pass that closes R9 |
| Expense and bank groups in the chart | `DIRECT_EXPENSES`, `INDIRECT_EXPENSES`, `BANK_ACCOUNTS`, `CASH_IN_HAND`, `FIXED_ASSETS`, `LOANS` all seeded |
| Vendor payments | Exist, with period locking |
| A single posting entry point | Phase 1. Anything new posts through `PostingService` or not at all |

**Genuinely missing, and the real shape of the work:**

1. **There is no `Expense` model.** Confirmed: 41 models, none of them an expense. The roadmap is right about this one.
2. **The expense groups are empty.** Of 20 seeded ledgers, exactly **one** sits in an expense group — `ROUND_OFF`, in `INDIRECT_EXPENSES`. There is no Rent, Salaries, Electricity, Telephone, Freight, Bank Charges or Professional Fees. *The groups exist with almost nothing in them*, so even with an `Expense` model there is nothing to debit. This reorders workstream 1: **the expense chart comes before the expense document**, and because it extends the default chart it lands on R6 (the chart has still not been reviewed by a practising CA) rather than dodging it.
3. **There is no `BankAccount` entity.** `BANK` is a single ledger with no account number, IFSC or opening balance, so there is nothing for a statement import to reconcile *against*. Statement import, reconciliation, cheque and PDC all sit behind that one model.
4. **No stock transfer, stock journal or adjustment document.** The movement vocabulary is reserved but there is no way to create one, and `batchNumber`/`serialNumber`/`expiryDate` have no writer.
5. **No cost centres or budgets.** These attach as dimensions on `JournalLine`, which means a migration on the one table Phase 1 made append-only — worth planning rather than discovering.

**Order of work, therefore:** seed the expense chart (and put R6's six questions in front of a CA while it is the live question) → `Expense` model, voucher-based, posting through `PostingService` → `BankAccount` → statement import and reconciliation → stock documents that write the dimensions already in the table → cost centres and budgets last, because they migrate `JournalLine`.


`Expense` module first — the doc rightly lists it as most important and it is entirely absent. Then Bank Accounts, statement import, reconciliation, cheque and PDC; then warehouses, stock transfers, stock journal, adjustments, batch and expiry, serial tracking, reorder alerts, valuation and ageing. Cost Centres and Budgets attach here as dimensions on `JournalLine` plus a budget table.

#### Workstream 1: expenses — built 12 December 2026

| Task | Status |
|---|---|
| Expense chart | **Done** — 22 operating heads, 5 direct and 17 indirect, none reserved so a tenant can regroup them. 4 tests pin the placements most likely to be "tidied" |
| Catch-up for existing tenants | **Done** — `scripts/reseed-chart-of-accounts.cjs`; applied on dev, 242 ledgers across 11 tenants, second run a no-op |
| `Expense` model and migration | **Done** — `20261212200000_expenses`, applied on dev. No lines, no stock, header-level GST |
| Engine support | **Done** — `expenses.ts` (14 tests): `allocateExpense`, `buildExpensePosting`. `DocumentType` gains `EXPENSE`; `RuleTarget` gains `settlement` and `expenseLedger` |
| API | **Done** — `GET/POST /expenses`, `GET /expenses/heads`, `GET /expenses/:id`, `DELETE /expenses/:id` (reverses, does not delete the entry) |
| ITC eligibility | **Done for expenses** — the field Phase 2 recorded as missing. Purchase *bills* still have no eligibility flag, so 3B table 4(B) is still incomplete |
| Expense UI | Not started — API only |
| Update an expense | Not started — `repostDocument` exists, so it is a small piece, but an edit that moves the ITC flag must reverse and re-post rather than patch |

**The rule the workstream is really about.** Section 17(5) blocks input credit on cars, food, entertainment, membership fees and works contracts. Blocked tax is not a receivable — nobody will refund it — so it is part of what the thing cost. Posting it to Input CGST instead overstates the credit in table 4 of the 3B, which is precisely what the department reconciles against GSTR-2B, *and* understates the expense, which overstates profit and the income tax on it. One mistake, two wrong returns, and a receivable that will never be received.

So **`itcEligible` has no default anywhere** — not the column, not the DTO, not the service. Defaulting to true inflates every claim for a tenant who never considers the question; defaulting to false silently discards real money. The caller must say, and is told why if they do not. The invariant that makes the flag safe to correct later is tested: the total charged is identical either way, so changing it moves which ledger holds the tax and never the amount paid.

**Why the allocation is not a posting rule.** A `PostingRule` is serialisable data by design, and data cannot hold a condition. So the decision happens before the rule, in a pure function that can be tested exhaustively; by the time a document reaches the rule, either the tax is in `tax` or it is already inside `taxableValue`.

**One engine change worth noting for later.** `RuleTarget` gained `expenseLedger`, which resolves to a ledger *code* carried on the document rather than to a slot in the posting map. Every other debit in the engine is a fixed role — sales, purchases, a tax head — that the map names once per tenant. An expense is the opposite: the head is what the person is choosing. A slot per head would mean a posting map that grows every time a tenant adds "Diwali Gifts". `resolveSlot` became `resolveLedger` to allow it, and everything else still goes through the map, so a tenant who has repointed `cash` keeps that — pinned by a test.

**A defect the dev test found that reading the code did not.** The head dropdown offered Purchase Account, Cost of Goods Sold, Purchase Return and Round Off. All four are expenses by nature; none is a thing a person may choose, because they are what the engine writes itself. Rent booked to Purchase Account balances, passes every other check, then overstates purchases, understates gross profit and disagrees with GSTR-2B — while the P&L's bottom line stays correct, so nobody looks. `isReserved` already marked exactly that set. The dropdown and the write path now exclude it **separately**: a filtered list is a convenience and never a control. This is the fourth defect of this shape in two phases — a column or flag that already existed and was not being read.

**Posting is strict for expenses, unlike invoices.** An invoice that fails to post is still an invoice: the customer has it and owes the money, which is why `postDocumentSoftly` exists. An expense is the reverse — the entry is its entire purpose, and an expense that did not post is a row appearing in no statement, reducing no profit, reconciling to nothing, with nobody able to tell. It is refused.

**Place of supply is derived from the two registrations, never read back off the tax charged.** Reading it off the split would make the two agree by construction and so never catch a supplier who charged the wrong head — which is the only reason to record a basis at all. For an inward supply it is the *recipient's* state, ours, the opposite of a sales invoice and the thing most likely to be coded backwards. Where both states are known and contradict the split, the expense is refused and the message names the head it should have been.

Verified on dev: 22 heads with no reserved one among them; six refusals each with a readable reason; **rent at ₹10,000 with ₹1,800 claimable against travel at ₹11,800 with nothing claimable, the same ₹11,800 leaving the bank both times**; trial balance ties at ₹59,960; the P&L lists every head; withdrawing an expense reverses its entry, Salaries nets to zero and the books still balance.

#### Workstream 2: input credit on supplier bills — built 14 December 2026

Closes the Phase 2 gap where 3B table 4(B) read zero. `PurchaseInvoice.itcEligible`, defaulting to **true** — unlike the expense flag, which has no default. The difference is real: a purchase bill here creates stock movements, so it is goods bought to resell, where credit is the ordinary case and blocking the exception; an expense is a genuine mix. True is also the only value that describes the rows already in the database, every one of which was posted with its tax debited to input GST.

The allocation is `allocateExpense`, the same engine function the expense module uses, because it is the same rule. A second copy for purchases is how the two would eventually disagree.

**Where the return and the books deliberately disagree, and why that is right.** Table 4(A) reports every rupee of tax suppliers charged, blocked or not, because that is what the portal auto-populates from GSTR-2B and what a mismatch is measured against; the blocked part is then reversed in 4(B)(1), which is the format the portal asks for. Netting it out of 4(A) instead would leave the return disagreeing with 2B by exactly the blocked amount. The **ledger** holds the net — `purchaseInvoiceDoc` never debits input tax for a blocked bill — so Input CGST/SGST/IGST equals 4(C), not 4(A). Two figures for two questions: what was charged, and what is claimable, each tying to the thing it is reconciled against.

Verified on dev: a blocked bill of ₹1,000 + ₹180 IGST leaves Purchase Account at ₹4,680 (carrying the whole ₹1,180), Input IGST unchanged at ₹630, and the 3B reading 4(A) ₹810 · 4(B) ₹180 · 4(C) ₹630 — the net matching the Input IGST balance exactly.

#### Workstream 3: bank accounts — built 14 December 2026

| Task | Status |
|---|---|
| `BankAccount` model and migration | **Done** — `20261214110000`, applied on dev |
| One ledger per account | **Done** — `ledgerId` is UNIQUE, so the one-to-one is a fact of the database and not a convention |
| API | **Done** — `GET/POST/PATCH/DELETE /banking/accounts`, balances read from the journal |
| Payment routing to a chosen account | **Done** — `bankAccountId` on `Payment` and `PurchasePayment`; the posting document carries `bankLedgerCode` and `bankAware()` prefers it over the map's generic BANK. A CASH settlement always routes to null, whatever account was passed |
| Statement import | **Done** — CSV, day-first dates, lakh grouping, Dr/Cr markers, header found below the bank's preamble. Re-importing the same file holds every row instead of duplicating it (`@@unique([bankAccountId, fingerprint])`), and unreadable rows are reported rather than dropped |
| Reconciliation | **Done** — suggestions scored by amount/date/reference, one entry matchable to one line only, ignore and undo-import. **Importing and matching post nothing**: the journal is untouched by the whole flow, which is the point. The summary compares the book balance to the bank's own printed closing balance, never to a sum of the imported lines — see the note below |
| Cheque and PDC | **Done** — a cheque has two dates and the system keeps both. An inward cheque posts to Cheques-in-Hand, never to a bank, until the bank credits it; clearing is its own entry on the bank's date; bouncing puts the debt back on the party. **A post-dated cheque posts nothing at all** until it is presented. See the note below |
| Banking UI | **Done** — `/banking`, three tabs: accounts, reconciliation, cheques and PDCs |

### Stock: the four things dev caught

**A transfer must not revalue stock.** The first version used the rate typed
on the transfer line for both legs, and moving 30 units between two of our own
godowns changed total stock value by 300 — because the rate someone typed was
not what the stock had cost. A transfer that silently revalues inventory is
the misstatement the valuation code goes to some length to avoid everywhere
else, and it would do it on an operation a user thinks of as carrying a box
across a yard. Each leg is now written per allocated lot, at that lot's own
cost, so the two legs are value-identical by construction rather than by
arithmetic that has to be got right. Proven on dev: a transfer sent with
`rate: 999` left both the quantity and the value unchanged.

**A transfer out of a warehouse that does not hold the stock is refused.** A
sale may legitimately go short — goods arrive before the paperwork — but you
cannot carry a box out of an empty godown, and allowing it would leave one
warehouse permanently negative and the other holding stock from nowhere.

**Nothing ever called `seedOpeningBalances`.** `Product.stock` carried history
from before the movement ledger existed, F3 never wrote a baseline, and no
script invoked the method that would have. So every valuation report saw only
what had traded since F3 shipped. Worse, the method as written seeded
`product.stock` wholesale — correct the day it was written, wrong now, because
it would double-count everything traded since. It now seeds `cached −
sum(movements)`: the part of the counter the ledger cannot explain.

It also **refuses to seed a negative gap**. 22 products on dev had a counter
below their ledger — tour packages and service charges, sold but never
received. "Opening −1" would assert the business began owing a unit it never
had, in the one table that is never corrected. They are reported for a human
to decide: mark them services, or record the missing purchases.

**A sale with no warehouse on the line was written unlocated.** Selling 10
units of a batch held in Main Godown produced a *third* row for that batch at
no location holding −10. The batch total stayed right and the per-warehouse
figures did not, so a picking list would have shown stock in a godown that no
longer had it. Movements now fall back to the tenant's default warehouse; a
tenant with no warehouses still records null, which is the single-location
business this feature is optional for.

**This is the sixth time** a column or capability existed and nothing used it:
the UQC columns, the place-of-supply basis, `isReserved`, `Ledger.openingBalance`,
`seed`'s unreachable additive path, and now `seedOpeningBalances` plus the
batch/serial/expiry columns themselves. The shape is always the same — the
schema anticipated a feature, the feature arrived, and the wiring between them
was never checked. Worth a standing rule: **when a Phase lands a column "for
later", the later work starts by grepping for who writes it.**

### Cheques: two dates, and the one that is not money yet

A cheque is the only instrument in this system with two dates that differ —
the date written on it and the date the bank moved the money — and almost
every cheque-related accounting error comes from collapsing them into one.

So the rules are:

- **An inward cheque is not bank money until the bank says so.** It posts to
  Cheques-in-Hand, a reserved ledger in its own group under Current Assets.
  Its own group, not a ledger under Cash-in-Hand, because a reader totalling
  Cash-in-Hand is asking how much money is physically on the premises, and a
  cheque is the wrong answer to that question.
- **Clearing is a dated entry, not an edit.** A cheque received on the 28th
  and credited on the 2nd is two facts in two months. If clearing edited the
  receipt, the receipt would silently move period and the statement would
  never agree. The original receipt is never touched.
- **An outward cheque credits the bank the day it is issued.** That is the
  convention Indian businesses and their auditors expect, and it is exactly
  why reconciliation has to tolerate a difference: an issued cheque the payee
  has not presented is a correct difference, not an error.
- **A post-dated cheque posts nothing.** Not a provisional entry, not a
  memorandum line. It is a promise the bank would refuse to honour today, and
  posting it would overstate this month's bank balance and profit on the
  strength of something that has not happened. It is held in PDC status until
  its date arrives — and `present()` refuses to run early, which is the one
  thing a PDC register exists to prevent.
- **A bounce charge is not part of the customer's debt.** It is the bank's
  fee and goes to Bank Charges as an expense. Netting it into the reversal
  would quietly inflate what the customer owes by the bank's fee.

Proven on dev against the trial balance: a 25,000 PDC left the total at
88,410 and appeared nowhere; an 8,000 cheque moved Cheques-in-Hand to 8,000
with every bank ledger untouched; clearing emptied Cheques-in-Hand and moved
8,000 into the account; a receipt-then-bounce left Cheques-in-Hand flat and
the banks untouched. The books tied at every step.

**One real defect this found:** a rule that named the `bank` slot directly —
which `CHEQUE_CLEARED` is the first to do — did not honour the document's
chosen bank account, so a cleared cheque would have landed in the generic
BANK ledger however carefully the account was picked. `resolveLedger` now
routes plain slot targets through `bankAware` too.

### The reconciliation difference, and why it is not a sum

The first version of the summary added up the imported lines and called that the
statement balance. On dev it reported a difference of 55,000 between a book
balance of 51,000 and a statement sum of -4,000 — not because anything was
wrong, but because the books held an opening balance the imported period did
not. A sum of imported lines is only a balance if every line the account ever
had was imported.

It now compares against the closing balance the bank itself printed, which is
comparable to a book balance by construction, and reports `comparable: false`
with a reason when no imported line carried one, rather than inventing a figure.
On the same dev data the difference became 5,023.60 — exactly the unmatched
5,000 plus the ignored 23.60. A reconciliation difference that is fully
explained by its own unmatched list is the result to aim for; a difference of
55,000 is an afternoon wasted.

**No report had to change**, which was the point of pairing each account with a ledger: the statements already report per ledger, so the accounts simply appear. On dev, "HDFC Current" shows as its own Trial Balance line at ₹50,000 against Capital, and the books tie at ₹86,140. The alternative — one Bank ledger plus a `bankAccountId` on every payment — would have meant teaching every statement to group by that column, and a reconciliation would be reading a dimension rather than a balance.

**No balance is stored on the table.** It would be a second answer to a question the journal already answers, and the two would drift the first time anything was reversed.

**A trap removed before it shipped, and the fifth of its exact shape.** The first version accepted an `openingBalance` and wrote it to `Ledger.openingBalance`. Testing on dev showed the account then reporting zero — because *no statement reads that column*; the Trial Balance, P&L and Balance Sheet are built from journal entries alone. A tenant entering ₹50,000 would have seen 0 with no way to find out why. It is gone rather than patched: an opening balance is a posting, needing a contra and a date that are decisions about the whole chart, and `POST /accounting/opening-balances` already takes it. Verified end to end.

That is now **five defects in three phases of the same shape — a column or flag that already existed and was not being read**: the UQC columns, the place-of-supply basis, the `isReserved` flag on expense heads, `Ledger.openingBalance`, and `seed`'s additive path that nothing ever called. It is worth treating as the house pattern rather than a run of bad luck: *when this codebase has a field, check what reads it before trusting it.*

#### Still to come in Phase 3

1. ~~**Expense UI**~~ **Done 14 Dec** — `/expenses`, with the input-credit question asked in rupees. ~~An **edit path is still missing**~~ **Done 15 Dec** — `PATCH /expenses/:id` reverses and re-posts rather than patching, and the screen says which of the two happened.
2. ~~**ITC eligibility on purchase bills.**~~ **Done 14 Dec** — see workstream 2.
3. ~~**Banking, beyond the master.**~~ **Done 14–15 Dec** — payment routing to a chosen account, CSV statement import, reconciliation against the bank's own printed closing balance, the cheque/PDC lifecycle, and `/banking`.
4. ~~**Stock documents**~~ **Done 15 Dec** — batch/serial/expiry are written by every document that moves stock, with warehouses, transfers, adjustments, stock journals, FEFO allocation, valuation, expiry, reorder and ~~ageing~~ **ageing (15 Dec)** reports, and `/stock`. ~~Closing stock (R9) still blocks valuation reaching the P&L.~~ **R9 closed 15 Dec** — see below.
5. ~~**Cost centres and budgets.**~~ **Done 15 Dec** — `CostCentre` master, `Budget` per period, the picker on the expense form, and `/cost-centres` with its performance and budget reports. The estimate below held: much cheaper than the plan assumed, and worth correcting here: this document said they "attach here as dimensions on `JournalLine` plus a budget table", and the Phase 3 baseline above warned that meant migrating the one table Phase 1 made append-only. **It does not.** `costCentre String?` is already on `JournalLine` in both the engine type and the Prisma model, added in Phase 1 "so the shape does not change later". So the remaining work is a `CostCentre` master, a picker, and grouping in the reports — no migration of `journal_lines` at all.

### Cost centres: two things dev caught

**The expense stored its centre and not one journal line carried it.** The
column was written, the form sent it, the register showed it — and the
performance report was empty while saying nothing was wrong. `buildExpensePosting`
constructs a *fresh* `PostingDocument`, so the field was simply not copied
across, and from there `postDocument` had nothing to stamp on its lines. **That
is the seventh defect of the house pattern in this codebase** — a field that
exists and that nothing downstream reads or forwards — and the first where the
value was written to its own table correctly, which is what made it invisible.
Four regression tests now assert the stamp reaches every line of the entry, not
merely that the expense row holds the code.

**A centre that had spent 4,000 reported a net of nil.** The list's first
version did `sum(debit) - sum(credit)` over the tagged lines, which is zero *by
construction*: both sides of a tagged entry carry the same code, deliberately,
so that each centre's slice of the journal balances on its own. Worse, it
contradicted the performance report one click away. Both now count only
`INCOME` and `EXPENSE` natures — what the centre cost, not what its entries
summed to.

**What is not tagged is stated, not hidden.** On dev the performance report
shows 4,000 against 86 untagged lines, and says so next to the total. A
cost-centre report showing a fraction of the P&L is the normal case while
tagging is optional; the alarming reading is the one where the gap is not
named. Equally, a code with no centre behind it is listed as orphaned rather
than dropped, so the report cannot disagree with the journal.

**An unknown code is refused, so the UI must offer the list.** `resolveCode` is
the gate — a typo becomes a 400, not a row in a report nobody can trace — which
is exactly why the expense form feeds its picker from `GET /cost-centres`
instead of taking free text. A refusal the user could not have avoided is a
defect in the screen, not in the rule.

### Ageing: the age of stock is the age of the layers that are left

The report that nearly shipped ages a product by the date it last moved. It is
the common shortcut and it answers a different question: a line bought every
week for three years is called three days old, and a dead line becomes "fresh"
the moment anyone touches it. The only honest source is the FIFO layer walk
the valuation already does — what remains unconsumed, and when *that* arrived.
So `ageStock` takes `valueStock(movements).layers` rather than movements, which
also means ageing and valuation can never disagree about what is on hand. Dev
confirms it: both report ₹1,32,440, and the bands sum to it.

**Opening balances have no age, and dev said so loudly.** The first run on dev
reported 419 shirts as **9,845 days old** with an average age of 6,664 days.
Nothing was wrong with the arithmetic: the tenant's pre-ledger stock came
across as one `OPENING` movement dated 2000-01-01, which `seed-stock-opening.cjs`
chose so that as-on-date stock would include it. That date is a placeholder,
the service seeder uses the day it ran instead, and neither is when the goods
arrived — an arrival date is simply not recoverable from a counter.

Opening stock is now its own band, outside the oldest and average figures,
exactly as `expiryBuckets` keeps undated lots in their own bucket rather than
inventing an expiry. It is still counted in the quantity and value totals, so
the report continues to tie, and it still counts as *stuck*: stock that
predates the ledger and is still on the shelf is at least that old, even
though how much older is unknown. The screen says which part of the headline
is a measurement and which is a floor.

**Ranked by value stuck, not by age.** Four hundred two-rupee screws that have
sat for a year are a tidy shelf; one machine at four lakh is working capital a
business can feel, and a buyer with an afternoon spends it on the second.
`oldestDays` is reported but never ranked on — it is a fact about one
forgotten unit, and it can sit still for a year while the real position
improves. `averageDays` is weighted by quantity for the same reason.

Verified on dev with back-dated receipts: a purchase 45 days old lands in
31–60 at its own cost, one 120 days old in 91–180, `oldestDays` reads 120, the
quantity-weighted average reads 7 against 200 units received the same day, and
`beyondDays=31` picks up all three.

### Closing stock: how R9 was actually closed

**Periodic, not perpetual, and never posted by software alone.** One entry at
the period end rather than a posting on every stock movement: it is what every
Tally SMB does, what a CA expects to find, and it means shrinkage and
write-offs need no posting of their own — the closing figure is simply lower
and the difference falls into cost of goods where it belongs. The price is
real and worth writing down: a ₹50,000 write-off is buried in cost of goods
rather than shown on its own line, which a tenant with a material one may
eventually want broken out. And nothing posts without a person: closing stock
is the one figure in a small trader's accounts that moves profit by lakhs and
has no document behind it, so "a cron job posted it" is the worst possible
answer to the first question an auditor asks.

**The entry, and why it is an entry.** `DR Stock-in-Hand / CR Closing Stock`
dated the period end, reversed as `DR Opening Stock / CR Stock-in-Hand` on the
following day. The tempting fix was to have the P&L fetch the valuation and
show it as a row; it would read correctly and it would be a lie, because the
Balance Sheet would still show no stock and the Trial Balance would not contain
the figure, so two statements would disagree about the same business. As an
entry, **no statement code changed at all** — the same payoff as giving bank
accounts their own ledgers. `CLOSING_STOCK` is INCOME nature, which looks odd
until you see what it is for: it is the reversal of purchases not yet sold, the
arithmetic on a nature-driven P&L is exactly right, and it leaves the Purchase
Account showing the year's gross purchases, which is the figure a CA asks for.
Crediting `PURCHASES` directly would give the same profit and destroy that.

**Three things dev caught, all of them real:**

1. **The first posting failed with "this business has no ledger CLOSING_STOCK".**
   `seed` has always been additive, but `ensureSeeded` short-circuited on "has
   any ledger at all", so the additive path was unreachable for every tenant
   created before a ledger was added to the chart. This document already listed
   `seed`'s unreachable additive path among the house-pattern defects; it had
   never actually bitten, and now it did. `ensureSeeded` compares the tenant's
   reserved-ledger count against the chart's and tops up the gap.

2. **Closing stock as at 15 December left out 15 December's own purchases** —
   ₹1,03,040 against the valuation's ₹1,32,440. A cut-off of plain midnight,
   which is the exact trap `period()` in the accounting controller already
   guards against and names "the single most-reported bug class in a
   date-filtered financial report". Every figure still tied, which is what made
   it invisible. Fixed with an `endOfUtcDay` helper beside `startOfUtcDay`, and
   applied to the valuation, lots, expiry and ageing reports too, which all had
   it. Verified: on 14, 15 and 16 December the closing preview, the valuation
   and the ageing report now agree to the rupee.

3. **A period that has not ended could be closed.** Dev accepted a closing as
   at 31 March 2027 in December 2026 and produced a plausible-looking set of
   accounts for a year with three months left to run — and a self-destroying
   one, since every purchase made between then and March would be charged in
   full while the closing figure beside it stayed frozen. Refused now.

**The statement's warning became period-aware rather than disappearing.** The
case to be careful about: a closing is dated the period end and reversed the
next day, so *any span containing both nets to nil* — correctly, because stock
carried out of one period is carried into the next. Read the whole year after
closing only at 31 December and the pair cancels, the purchases stand
undiminished, and the statement looks exactly as it did before the feature
existed. Nothing is wrong and the figures cannot say so. So the P&L reports
which of three cases it is in: closed to this period's end (green, naming the
figure and the method), closed to an earlier date (amber, saying to read the
statement up to that date), or not closed at all.

### Phase 4 — Enterprise and breadth · ~24+ weeks
Multi-company and multi-branch; multi-currency; payroll and HR; CRM (leads, follow-ups, statements, WhatsApp and email automation); approval workflows; document management; notification centre; backup and restore; public API. Manufacturing and BOM last — least demand in the current tenant mix, highest cost, and blocked on fractional quantities anyway.

#### Measured baseline, 15 December 2026 — read this before believing the scope above

Measured first, as Phase 3 was, because this document has been wrong about what
exists in every phase so far. What is actually there:

| Phase 4 item | Actual state |
|---|---|
| Multi-company | **Nothing.** `User.tenantId` is a single nullable FK, and *both* user-creation paths refuse an email that already exists anywhere — the comment on one says "login is by email alone, so it must be unique across all active accounts". So one proprietor with two firms needed two logins and two passwords. |
| "Manage Business" | Not multi-company. A read-only mirror of the platform-admin figures, gated by a **hard-coded tenant-id allowlist** in `apps/web/app/lib/manageBusiness.ts`. |
| `TenantsController` | A stub. `GET /tenants` returns `{ module: 'Tenants', status: 'Working' }`. |
| Branches | Only warehouses, and those are stock-only by design — a warehouse deliberately has no ledger. **Built 15 Dec 2026** — as a dimension over the existing cost centre, not as a second ledger; see below. |
| Roles | Still the coarse `Role` enum §6 said must be refined *before* vouchers, period close and payroll ship. Two of those three have now shipped. **Open debt, not Phase 4 scope.** |

**The measurement that decided the order of work:** 186 endpoints read the
tenant from `@CurrentUser()`, and every one of them gets it from a single
function — the JWT strategy's `validate`. The active business is therefore
decided in *one place* for the whole API, and switching businesses is
re-issuing a token rather than touching forty modules. That is why
multi-company is first: it is structurally cheaper now than after payroll and
CRM are built against a single-company shape, exactly as cost centres were
cheap because the dimension was already on the line.

Dev data at the time: 16 tenants, 21 active users, 16 ADMINs (one per tenant),
4 team USERs, 1 SUPER_ADMIN with no tenant, and **no email on more than one
user row** — consistent with the application-level rule, and it means the
feature is net-new rather than a migration of anyone's existing workaround.

#### Multi-company — built 15 December 2026

`TenantMembership` (userId, tenantId, role, isDefault, isActive), backfilled in
the same migration from `users` so there is no window in which a login exists
with no access. 24 memberships for 24 users-with-a-business, one default each,
roles identical, nothing disagreeing with its user row.

**What is authoritative, written down once.** A membership decides access and
the role *within that business* — a person is ADMIN of the firm they own and
may be only a USER in their brother's. `User.tenantId` and `User.role` keep
their rows and now mean one narrower thing each: the business the login was
created under, and the role it was created with. Nothing reads them for
authorisation. That boundary is stated on the model, in the service and in the
JWT strategy, because two sources of truth for "may this person post to these
books" would be the worst instance yet of the pattern this codebase has been
bitten by seven times.

**The session is the token, not a column.** `POST /auth/businesses/:id/switch`
issues a fresh token pair. A mutable "current business" on the user row would
have made every in-flight request's tenant a race with a dropdown; a token
cannot change which books a request belongs to after that request has started,
and two tabs can sit in two businesses at once.

**The same defect in four places, which is the finding worth keeping.** `login`,
`register`, `switchBusiness` and `getMe` each built the session payload by hand
from `user.tenant` — the business the login was *created* under. Multi-company
made all four wrong at once in the nastiest possible way: the token was issued
for the right business while the payload named the wrong one, so the app
operated correctly on business B under business A's name, plan and feature
flags. Nothing looked broken. Dev caught it in `getMe` first, and only then in
the other three. They now share one `sessionUser`, and `refresh` reads the
business off the refresh-token row rather than the user row — otherwise a
switched session would be thrown back to its home business at whatever moment
the access token happened to expire.

**The switcher — and the one thing it must never do.** It sits above the user
card in both sidebars, and a switch **reloads the application** rather than
re-rendering it. That is blunt and it is correct: every page in this app holds
its rows in React state, so a switch that only swapped the token would leave
the Invoices page showing the previous business's bills under the new
business's name — the same class of defect as the four session payloads, and
the same reason it is dangerous, which is that nothing looks broken. A reload
is the only way to be certain no component, store or in-flight request is still
holding the old business, and it happens once, at a moment the user chose. It
lands on the dashboard rather than the current page, because a page that exists
for one business may be switched off in another.

**A hidden button is not a rule.** The switcher hides "add another business"
from team members. The API did not, so an accountant invited into someone
else's books could have created businesses from that seat — each a fresh FREE
tenant outside the inviter's plan, none of it anything the inviter agreed to.
There is now a server-side check and a ceiling of ten businesses per login,
because an unbounded endpoint that writes tenant rows should not stay
unbounded.

**The result that proves the design.** The same login, the same password:
ADMIN in one firm and USER in another, with `/expenses` — an `@Roles(ADMIN)`
endpoint — allowed from the owner's seat and refused with 403 from the team
member's, in the same session, by switching. The role genuinely follows the
business rather than the user row, which is the thing the membership table
exists to make true.

**Verified on dev, end to end.** A new login gets its membership in the same
transaction as the user. A second firm is added without moving the session —
creating a business and moving into it are two decisions, and a user who adds
next year's company in March should not find March's invoices being raised
against it. A duplicate business name on one login is refused. Switching gives
a token that sees a different set of books: writing a customer, a product and
an invoice into the second firm left the first with zero of each, and the
second firm's invoice numbering started at INV-00001. A business the login does
not belong to is refused with 403. Accounting's own per-business gate still
applies. After a refresh, the session is still on the business it was on.

#### Multi-branch — built 15 December 2026

**The design decision, made before any code: a branch is a dimension, not a
second set of books.** Two shops in one state share a GSTIN. They file one
GSTR-1 between them, they have one Trial Balance, and their stock is one pool
the owner moves between godowns. Making each shop a tenant would split all of
that and then ask the owner to add it back up by hand each month — and the
figure they arrived at would not be the figure on the return. A shop in
*another* state genuinely is a separate registration, and that case was already
served the day before: it is a second business, which `TenantMembership` lets
one login hold. So `Branch.stateCode` exists to be **refused** when it differs
from the tenant's, not to enable anything.

**So it reuses the dimension that already exists.** Each branch owns a cost
centre (`BR_MUM`), created with it; every document raised there posts with that
code on every line, through `PostingDocument.costCentre`, which has stamped
every line since Phase 1. Branch profitability is therefore the Phase 3
cost-centre performance report — not a second report. No new column on
`journal_lines`, no second reporting stack, and the branch P&L cannot disagree
with the cost-centre one because they are the same query. Verified on dev:
Mumbai 2,800 and Pune 1,600 against a Trial Balance of 5,664 that ties, with
the four lines of the pre-branch bill correctly stated as untagged.

**What is genuinely new is small:** its own number series, its own address on
the bill, and its own godown so a Pune sale does not relieve Mumbai's stock.
`NumberSeries.branchId` and `Invoice.branchId`; `MUM-INV-00001` and
`PUN-INV-00001` issued independently, verified on dev.

**Three decisions written onto the model.**

- **A branch draws from its own series or from nothing.** `generateDocumentNumber`
  falls back to the legacy tenant counter for a tenant with no series — that
  fallback is what made the series switchover safe. For a branch it is a trap:
  it would issue `INV-00042` for a bill the customer was told came from Pune,
  and nothing downstream would notice. So a named branch with no series row
  throws instead.
- **INVOICE and ADVANCE are seeded, and nothing else.** Those are the two the
  invoice service draws from, and they come as a pair because a settled advance
  is renumbered into the regular series. The other eleven document types cannot
  stamp a branch yet, so seeding them would put rows in `number_series` that
  nothing reads — the column-with-no-writer problem created rather than solved.
- **A closed branch's code is never handed back**, unlike a cost centre's. A
  customer holding `PUN-INV-00042` has to still be able to be told which shop
  issued it. Closing retires the series and the cost centre; reopening restores
  both and the numbering carries on from where it stopped (verified: `PUN-INV-00003`
  after a close and a reopen, not a restart at 1).

**The defect this found, which is the ninth instance of the house pattern — and
the first in the other direction.** The pattern has always been *a column
exists and nothing writes to it*. This was the inverse: **a constraint exists in
the database and nothing in the repo shows it.**
`20261206130000_number_series` created a *partial* unique index —
`(tenantId, documentType) WHERE fiscalYearId IS NULL` — precisely because
Postgres treats NULLs as distinct, so the Prisma unique index does not actually
enforce the continuous case. Prisma cannot express a partial index, so it is
absent from `schema.prisma`, and `20261215200000_branches` widened the Prisma
index believing that was the constraint. Result: the **first** branch got its
series and the **second** died with a bare 500. It could only ever have been
caught at the second branch, and it was, on dev.
`20261215213000_branch_series_uniqueness` replaces the one partial index with
two — business-wide (`branchId IS NULL`) and per-branch (`branchId IS NOT NULL`,
so no nullable key column and a real constraint) — and `schema.prisma` now
carries a comment telling the next reader that its `@@unique` is not the whole
story.

**Two more found by testing the thing rather than the code.** A closed branch
reported "that branch does not exist", because `resolve` filtered on
`deletedAt: null` — it exists, it is closed, and the difference is the
difference between reopening it and hunting for a data problem. And
`includeInactive` lifted only the `isActive` filter while closing sets
`deletedAt` too, so "show closed branches" returned the same list as without
it and the Reopen button had nothing to appear on.

---

#### Multi-currency — built 15 December 2026

**The one decision everything else follows from: the books are in rupees.** An
Indian SMB's functional currency is INR. Every journal line, every statement
and every GST return is in rupees, and a Trial Balance that mixes currencies is
not a Trial Balance. So a foreign-currency document is *recorded* in rupees at
the rate on its date, and the foreign amount it was agreed in is carried
alongside as a fact about the document.

Concretely: **every existing money column keeps meaning rupees**, and the new
columns (`currency`, `exchangeRate`, `rateSource`, `foreignTotal`) sit beside
them. This is not stylistic. Sixteen live tenants, every report and three GST
returns read those columns as rupees; a column that sometimes held dollars
would make all of them sum dollars into rupee totals and none of them would
crash. A wrong figure that ties is worse than a failure. The defaults — `INR`
and a rate of 1 — make every existing row correct without being touched.

**What is actually hard is not the multiplication.** A receivable is recorded
at the invoice-date rate and stays there. USD 1,000 invoiced at 83.00 is a
receivable of 83,000; paid when the rate is 84.50 it brings in 84,500. The
extra 1,500 is **not** more sales — the sale was 83,000 and the GST was charged
on 83,000, and restating it would mean amending a filed return. It is an
exchange gain, its own line in the P&L under AS 11 / Ind AS 21. Posting it to
Sales makes revenue disagree with the GSTR-1 for no visible reason; leaving the
receivable short makes a fully-paid customer look like they still owe money
forever, and an ageing report nobody can clear is how a ledger stops being
trusted.

Verified on dev, which is the whole feature in four lines:

```
USD 1,000 bill at 83.00   ->  DEBTORS 83,000, foreignTotal 1,000
USD 1,000 received at 84.50 ->  BANK 84,500 / DEBTORS 83,000 / EXCHANGE_GAIN 1,500
                                bill PAID, due 0, customer outstanding -83,000
P&L: Sales ... | Exchange Gain 1,500   (its own line, Trial Balance ties)
```

And the case that proves the design: **USD 400 of that bill received at 84.50
cleared exactly 33,200 — 40% of 83,000 — and the remaining USD 600 at 82.00
cleared the other 49,800 and closed the bill at zero due**, with a gain of 600
and then a loss of 600. A foreign bill settles exactly in its own currency
however the rate moves, because the receivable is always relieved at the rate
it was booked at.

**Four decisions written onto the code.**

- **Which rate is a legal question, not a rounding one.** `rateSource` records
  CBIC / RBI / BANK / MANUAL because an export invoice has two legally distinct
  rates attached: a GST return must convert the taxable value at the rate
  notified under Rule 34 of the CGST Rules, while the books are kept at the
  dealt rate. They differ routinely. The code does not choose between them; it
  records which was used so a return and a ledger can legitimately disagree and
  the reason is written down rather than looked for.
- **No rate is fetched automatically.** Stated in the UI: *a rate nobody chose
  is a rate nobody can defend to an auditor.*
- **The gain and the loss are two non-negative fields, not one signed one.**
  `line()` flips a negative amount to the other side of the same ledger — right
  for a round-off, catastrophic here: a loss would post as a debit to Exchange
  *Gain*, giving a gain account with a debit balance that nets correctly and
  reads as nonsense.
- **One voucher per event.** The exchange legs are inside the receipt, not a
  journal beside it. Both drop out on `skipIfZero` for a rupee receipt, so the
  entry for every receipt that exists today is byte-for-byte what it was — the
  golden-ledger fixture confirms it.

**The error the engine caught, which would otherwise have shipped as a
plausible voucher.** The sign convention is **not** symmetric between the two
payment rules, and the intuition that it is cost an hour. A payable booked at
83,000 that costs 84,500 to settle is a LOSS of 1,500, and 84,500 is what
leaves the bank — `settled` PLUS the loss. On a receivable a loss means LESS
came in. Reusing one derived amount for both produced an entry with debits of
84,500 against credits of 81,500; `UnbalancedEntryError` refused it. That check
is the only reason it did not become a second, silently wrong rule. There are
now two keys, `settledWithExchange` and `settledLessExchange`, and the
asymmetry is written on them.

**The guard that was decoration until dev proved it.** `assertValidRate`
rejected rates above 100,000 as a typo guard. The typo people actually make is
a factor of 100 — `8300` for `83.00` — which sailed through, and dev duly
accepted a USD 1,180 export bill as a receivable of **₹98 lakh**. The bound is
now 1,000: sterling, the dearest currency offered, trades near 110, so that
leaves nine times the headroom and still catches the slip. Written on the
function: the same slip in the other direction (`0.83` for `83.00`) cannot be
caught by any arithmetic here, so this is not a safety net.

**What is NOT done, stated rather than implied.** The import side has its
columns (`purchase_invoices`, `purchase_payments`) and the engine's
`PAYMENT_MADE` rule handles a payable's exchange difference and is tested — but
`purchases.service.ts` does not yet pass a currency, so every purchase is still
recorded as a rupee bill at a rate of 1. That is inert and correct, not broken,
and it is the next piece. Year-end restatement of outstanding foreign balances
(`restatementDifference`, AS 11's closing-rate requirement) is written and
tested in the engine with **no caller** — deliberately listed here as the tenth
instance of the house pattern, created knowingly this time, so that whoever
builds the year-end close starts by grepping for it.

---

**Full document, solo: ~66–79 focused weeks ≈ 15–18 months.** Phases 0+1 alone: **~14–19 weeks ≈ 4–5 months.**

---

## 6. Cross-cutting items the document omits

- **Tenant gating.** Every module needs a `Tenant.*Enabled` flag in the existing style plus plan-tier mapping. Accounting must not appear in a FREE clinic's sidebar on day one.
- **Roles and permissions.** `Role` is a coarse enum. Vouchers, period close and payroll need finer grain before they ship.
- **Sidebar IA.** The doc proposes ~70 items across 10 groups. Drive it from tenant flags and `businessType` (already present) or it becomes unusable for the clinic and saloon tenants actually onboarded.
- **Number series.** Prefix+counter pairs on `Tenant` do not scale to a dozen voucher types and have no fiscal-year reset. Replaced in Phase 0.
- **Performance.** Statements over a growing `JournalLine` want monthly per-ledger balance snapshots. At 30 invoices a month this is years away — design the seam, do not build it.
- **Migration safety.** Live DB is Neon Postgres (`ap-southeast-1`), deployed via versioned folders on Hostinger. Each migration needs a verified `pg_dump`, a reconciliation report, and a tested rollback. Note the repo's `billnova_backup.dump` is 34 KB from August — **not** a usable backup; take a fresh one.
- **Deploys.** The live web build carries edits that exist only in `deploy/web-new`, not in git. A migration release touching both apps needs that divergence resolved first or the deploy will silently drop live-only changes.

---

## 7. Risk register

| # | Risk | Severity | Mitigation / owner |
|---|---|---|---|
| R1 | Rewriting the money path with zero existing tests on it (§2.5) | **High** | Golden-ledger fixture lands before the first posting. Non-negotiable gate. |
| R2 | 15–18 months solo with 5 active tenants; product may be dead before Phase 2 ships | **High** | Hard stop at the Phase 1 decision point. Judge on §7 signal, not sunk cost. |
| R3 | Decimal sweep misses a site; silent misstatement rather than a crash | Medium | ESLint ban on raw arithmetic over amounts; per-tenant reconciliation report; 17 tenants is few enough to eyeball every one. |
| R4 | GST rules change, or e-invoice turnover threshold shifts | Medium | Adapter boundary; no GST rule hard-coded outside the engine's config. |
| R5 | GSP/IRP procurement is the long lead time, not the code | Medium | Start provider selection in parallel with Phase 0; sandbox stub keeps code unblocked. |
| R6 | Default Chart of Accounts wrong for Indian SMB | Medium | **Still open, deliberately.** Phase 1 shipped on the engineer-written chart; `Tenant.accountingEnabled` defaults to false, so no tenant sees a statement from it. Six questions recorded at the foot of `chart-of-accounts.ts`; only Q4 changes the schema. CA review before any tenant is switched on. |
| R9 | Purchases expensed on receipt with no closing stock, so a trader's P&L shows a large phantom loss (Phase 1 rehearsal, 8 Dec) | ~~**High**~~ **Closed 15 Dec 2026** | **Periodic**, with the figure taken from the F3 valuation and posted by a person, never automatically. `CLOSING_STOCK` and `OPENING_STOCK` ledgers, a `CLOSING_STOCK`/`OPENING_STOCK` posting rule, a `stock_closings` row carrying the valuation, the method and any physical count that overrode it, and `/stock` → Closing stock. Verified on dev: closing 30 Nov 2026 at ₹1,08,800 moved the period from a net loss of 3,800 to a profit of 1,05,000, put the stock on the Balance Sheet, left December carrying the cost, and the Trial Balance ties throughout. |
| R7 | `deploy/web-new` divergence from git corrupts a web release | ~~Medium~~ ~~Closed~~ **Reopened and fixed 8 Dec 2026** | The 7 Dec reconciliation was right that the folder is *behind* git, and wrong that this made it harmless. `scripts/deploy.sh` builds from `deploy/web-new`, not from `apps/web`, so the Phase 1 UI deployed to dev as three 404s: the pages existed in git and the deploy never saw them. A "verified" deploy of a stale tree is worse than a failed one. Fixed by syncing `apps/web/app/` into `deploy/web-new/app/` before building, preserving the live-only paths — `app/icon.png`, `app/apple-icon.png`, `app/favicon.ico`, `public/` and `.env.production` — and `next.config.ts`, which is **not** stale: it carries `output: "standalone"`, which `apps/web` does not and the deploy requires. Verified by hash either side of the sync. **The standing rule: sync source from `apps/web` into `deploy/web-new` before every web deploy, or make the script do it.** Until the script does, this is a manual step and therefore still a live risk. |
| R8 | Solo bus factor across a 15-month accounting build | Accepted | Documented posting map and fixture suite are the only real hedge. |
| R10 | An API deploy inherits `node_modules` and never regenerates the Prisma client, so a schema change ships a client that has never heard of the new column | ~~High~~ **Fixed 8 Dec 2026** | Found by the Accounting flag returning "Internal server error" on dev: migration applied, column present, schema on the server, client eight hours stale — every query touching it threw, and `assertEnabled` selects the same column, so the whole module was dead. Nothing caught it: `/health` stayed 200 and the deploy's own verification passed, because a stale client fails per-column at runtime rather than at boot. `scripts/deploy.sh` now runs `prisma generate` against the shipped schema and fails the deploy if it fails. **This was latent for every schema change, not just this one** — Phase 0 escaped only because that client was regenerated by hand. |

---

## 8. Immediate next steps

1. **This week** — the §2.1 rounding fix and the totals consolidation. One week, fixes a confirmed live data defect, and is a prerequisite for everything else.
2. Freeze Phase 0 scope. No feature work in parallel.
3. Take a fresh `pg_dump` of the Neon database and verify a restore locally. The in-repo dump is unusable.
4. Reconcile the `deploy/web-new` live-only edits into git.
5. Write the golden-ledger fixture — before any engine code.
6. Have a practising CA review the seeded Chart of Accounts.
7. Design the tax breakup schema against a real GSTR-1 JSON schema, not against the UI.
8. ~~**Decide closing stock (R9)**~~ **Done 15 Dec 2026.** Periodic, from the valuation, posted by hand. The CA review is no longer blocked on a phantom loss.
9. ~~**Build the statement UI.**~~ **Done and on dev.** The six statements, the General Ledger drill-down and the voucher pages are live on `dev.billcrafts.com`, with `irfan-trading-co` switched on as the first tenant.
10. **Before Phase 2** — answer the §7/R2 question: did Phase 1 move activation? The signal to watch is tenants issuing invoices in the last 30 days, which is **5 today**. If it is not meaningfully higher after Phase 1 ships, the problem was never the feature gap, and Phases 2–4 should not be started.
