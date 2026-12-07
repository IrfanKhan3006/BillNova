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

**Phases 1–4: not started.** No `Expense`, `CostCentre`, `Budget`, `Employee`, `Currency`, GST return, e-invoice, banking or payroll code exists. Nothing in this document should be read as suggesting otherwise.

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

### Week 1 — Quick wins · **CODE COMPLETE, backfill pending approval**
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

### Phase 0 — Foundations · ~3–4 weeks · **IN PROGRESS**

| Item | Status |
|---|---|
| F1 Decimal migration | **Done** — 107 columns, 22 tables, applied locally and verified |
| Fractional quantities | **Done** — end to end, web and API |
| F2 Tax breakup model | **Schema done**, applied locally. Split not yet computed on write; backfill pending state codes |
| Golden-ledger fixture | **Done** — exact Trial Balance, P&L, Balance Sheet |
| Posting engine core | **Done but UNWIRED** — pure, tested; no Prisma models, `postDocument` never called |
| Migration verification + runbook | **Done** — two bugs found and fixed by running it |
| F3 `StockMovement` + `Warehouse` | **Partial** — schema, migration, service, 34 tests; wired into invoices and purchases, **challan path NOT converted** (agent cut off) |
| F4 `FiscalYear` + period lock | **Partial** — schema, migration, service, 18 tests; lock wired into invoices only, **not purchases or the other eight document types** |
| F4 `AuditLog` | **Done** — Prisma client extension, so coverage is automatic |
| `NumberSeries` | **Schema + formatter only** — 13 tests; **no allocator service, nothing uses it**; tenant prefix/counter columns still in use |
| Test suite | Green: 9/9 API suites (59 tests), 6/6 engine suites (121 tests) |
| Local database | All 7 + 3 migrations applied; 5 new tables created; Decimal verification PASS (POST) |
| Production | **Untouched.** 10 migrations unapplied, 4 defective invoices unfixed |

### What is actually left in Phase 0

1. ~~**Convert the challan stock path** to the ledger (F3 stopped here).~~ **Done.** `moveStock` now calls `StockService.recordMovements` with `sourceType: 'DELIVERY_CHALLAN'`, and the create path was restructured so the movement follows the challan rather than preceding it. A fractional-quantity bug was fixed on the way: the challan path rounded `qty` to a whole number.
2. ~~**Wire the period lock** into purchases, credit notes, debit notes, challans, quotations and orders.~~ **Done.** (This entry previously said "currently invoices only", which was wrong: before this change `assertPeriodOpen` was called from nowhere at all — F4 left an unused import in `invoices.service.ts` and nothing more.) It is now called from every document write path: invoices (create / update / cancel), purchases (create / delete / vendor payment), credit notes, debit notes and challans (create / update / cancel), sales orders, purchase orders and quotations (create / update), and customer receipts in `payments.service.ts`. Three notes on the shape of it:
   - The guard sits in the `createWithin` funnel, not in `create`, so the convert-from paths (`createFromInvoice`, `createFromSalesOrder`, `createFromQuotation`, …) cannot bypass it.
   - An edit has **two** dates to answer for, and the easy one to miss is the second: moving a document *out* of a closed period changes that period's figures just as much as moving one in. `FiscalYearService.assertPeriodOpenForEdit` checks both ends, and skips the second query when the date is unchanged — covered by `fiscal-year.service.spec.ts` (8 tests).
   - `StockService` is deliberately **not** guarded. It is the ledger primitive; the guard belongs at the document boundary that calls it, and putting it in both would mean a stock reversal could be refused halfway through a document write. The one unguarded caller is `seedOpeningBalances`, which is an explicit admin action.
   - Quotations and orders post nothing to the ledger today, so locking them is a consistency choice rather than an accounting requirement — they draw from the same number counters and convert into documents that do post. Worth revisiting if it annoys users.
3. **Build the NumberSeries allocator**: the atomic `UPDATE ... RETURNING`, a seeder for the 17 existing tenants, and switch `generateDocumentNumber` over to it. Until then the schema is inert.
4. **Compute the GST split on write** — `cgstAmount`/`sgstAmount`/`igstAmount` are columns that nothing populates yet, and `isInterState` is never derived.
5. ~~**Review both agents' code line by line.**~~ **Done.** F3's `stock.service.ts` and F4's audit extension were read in full. Findings: the audit trail had no tests at all, now covered by `audit-record.spec.ts` (14 tests) for redaction, credential-table exclusion and non-recursion; both agents had picked the same migration timestamp `20261206120000`, leaving apply order undefined — renumbered to `100000`/`110000` after verifying mutual independence; and `DocumentType` collided between `ledger.ts` and `number-series.ts`, so the latter is now `NumberedDocumentType` with the reason the two sets differ written down. One adversarial test I wrote turned out to be wrong rather than the code — `line()` already normalises sub-paise via `toAmount` — and was kept as a regression test.
6. **Reconcile `deploy/web-new`** with git before any production deploy (risk R7).

No user-visible features. Everything behind flags.

**Done when** a scripted fixture of documents produces an exactly-asserted Trial Balance, P&L and Balance Sheet (achieved); and a dry-run report shows pre- and post-migration totals identical per tenant for all 17 tenants (script written, not yet run against production).

**Open decision blocking Phase 1:** the Chart of Accounts in `packages/billing-engine/src/chart-of-accounts.ts` is engineer-written and not CA-reviewed. Two questions change the Phase 0 schema, so they must be answered before Phase 1 code depends on them:
1. Debtors and creditors as control ledgers with a party dimension (current choice), or a ledger per party as TallyPrime does.
2. Input CGST/SGST/IGST under Current Assets (current choice), or under Duties & Taxes alongside the output taxes as Tally does. This changes the asset/liability split on the Balance Sheet, though not the net or the profit.

### Phase 1 — Core accounting · ~10–14 weeks
Seeded default Indian Chart of Accounts; Ledger Groups and Accounts; engine wired into Invoice, Purchase, Payment, CreditNote, DebitNote; Journal, Contra, Receipt and Payment vouchers; Day Book; General Ledger; Trial Balance; P&L; Balance Sheet; backfill and opening balances.
**Done when** a practising CA signs off that Trial Balance ties and the Balance Sheet balances for three real tenants.

> **Decision point. Stop here and re-read §7 before committing further.**

### Phase 2 — Indian taxation · ~12–16 weeks
GST configuration per tenant; HSN/SAC master with UQC; rate-slab registers; GSTR-1 and GSTR-3B as portal-schema JSON plus Excel; GSTR-2A/2B import and reconciliation; ITC tracking; TDS/TCS. **E-Invoice and E-Way Bill last** — they need a GSP/IRP provider, credential storage, idempotent IRN generation with retry, and cancellation windows. Build them as an outbound adapter with a sandbox stub so vendor onboarding never blocks the rest.
**Done when** a GSTR-1 JSON generated from real tenant data is accepted by the portal's offline validation utility without manual edit.

### Phase 3 — Banking, inventory depth, expenses · ~16–20 weeks
`Expense` module first — the doc rightly lists it as most important and it is entirely absent. Then Bank Accounts, statement import, reconciliation, cheque and PDC; then warehouses, stock transfers, stock journal, adjustments, batch and expiry, serial tracking, reorder alerts, valuation and ageing. Cost Centres and Budgets attach here as dimensions on `JournalLine` plus a budget table.

### Phase 4 — Enterprise and breadth · ~24+ weeks
Multi-company and multi-branch; multi-currency; payroll and HR; CRM (leads, follow-ups, statements, WhatsApp and email automation); approval workflows; document management; notification centre; backup and restore; public API. Manufacturing and BOM last — least demand in the current tenant mix, highest cost, and blocked on fractional quantities anyway.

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
| R6 | Default Chart of Accounts wrong for Indian SMB | Medium | CA reviews the seed before Phase 1 code depends on it. |
| R7 | `deploy/web-new` divergence from git corrupts a migration release | Medium | Reconcile live-only edits into git before the Phase 0 deploy. |
| R8 | Solo bus factor across a 15-month accounting build | Accepted | Documented posting map and fixture suite are the only real hedge. |

---

## 8. Immediate next steps

1. **This week** — the §2.1 rounding fix and the totals consolidation. One week, fixes a confirmed live data defect, and is a prerequisite for everything else.
2. Freeze Phase 0 scope. No feature work in parallel.
3. Take a fresh `pg_dump` of the Neon database and verify a restore locally. The in-repo dump is unusable.
4. Reconcile the `deploy/web-new` live-only edits into git.
5. Write the golden-ledger fixture — before any engine code.
6. Have a practising CA review the seeded Chart of Accounts.
7. Design the tax breakup schema against a real GSTR-1 JSON schema, not against the UI.
8. **Before Phase 2** — answer the §7/R2 question: did Phase 1 move activation? The signal to watch is tenants issuing invoices in the last 30 days, which is **5 today**. If it is not meaningfully higher after Phase 1 ships, the problem was never the feature gap, and Phases 2–4 should not be started.
