#!/usr/bin/env node
/**
 * Backfills the GST heads on documents written before the split existed.
 *
 * The F2 migration added `cgstAmount`, `sgstAmount`, `igstAmount`,
 * `taxableValue` and `isInterState` and defaulted them all to 0/false, and
 * nothing populated them until now. So every historic invoice and supplier
 * bill carries a `taxAmount` with no heads behind it, and a GSTR-1 generated
 * from that data would report every supply as zero-rated.
 *
 * WHAT IT CHANGES
 * Only the head columns and `taxableValue`. It does NOT touch `taxAmount`,
 * `subTotal`, `totalAmount`, `roundOff` or any line's `total` -- no
 * customer-facing figure moves and no document is restated. It derives the
 * heads *from* the stored `taxAmount`, so they sum back to it exactly.
 *
 * HOW IT DECIDES INTRA- VS INTER-STATE
 * Tenant state code versus the customer's (or, on a purchase, the vendor's).
 * When either is missing -- which is most walk-in customers -- it assumes
 * intra-state, the same default the write path uses, and counts those rows
 * separately in the report. Those are the rows to look at before filing
 * anything off this data; the assumption is recorded nowhere in the row
 * itself, which is a limitation of backfilling rather than of the split.
 *
 * `taxableValue` is set to the line's `total - taxAmount`, which is the value
 * after discount and before tax.
 *
 * Usage:
 *   node scripts/backfill-gst-split.cjs            # dry run, reports only
 *   node scripts/backfill-gst-split.cjs --apply    # writes
 *
 * Requires DATABASE_URL and a generated Prisma client. Take a verified
 * pg_dump before running with --apply.
 *
 * See docs/ACCOUNTING_ROADMAP.md section 3 (F2).
 */
const { PrismaClient } = require('@prisma/client');

const APPLY = process.argv.includes('--apply');
const prisma = new PrismaClient();

const r2 = (v) => Math.round((Number(v) + Number.EPSILON) * 100) / 100;

/** Two-digit state code from a GSTIN, or null if it is not plausible. */
function stateFromGstin(gstin) {
  if (!gstin) return null;
  const t = String(gstin).trim().toUpperCase();
  if (t.length !== 15) return null;
  const code = t.slice(0, 2);
  return /^\d{2}$/.test(code) && code !== '00' ? code : null;
}

function normState(code) {
  if (code === null || code === undefined) return null;
  const t = String(code).trim();
  if (!/^\d{1,2}$/.test(t)) return null;
  const p = t.padStart(2, '0');
  return p === '00' ? null : p;
}

/**
 * The same split the engine does: CGST rounded, SGST the remainder, so the
 * two always sum back to `taxAmount` exactly.
 */
function split(taxAmount, taxRate, interState) {
  const tax = r2(taxAmount);
  const rate = Number(taxRate) || 0;

  if (interState) {
    return {
      cgstRate: 0, cgstAmount: 0,
      sgstRate: 0, sgstAmount: 0,
      igstRate: rate, igstAmount: tax,
    };
  }

  const cgst = r2(tax / 2);
  return {
    cgstRate: rate / 2, cgstAmount: cgst,
    sgstRate: rate / 2, sgstAmount: r2(tax - cgst),
    igstRate: 0, igstAmount: 0,
  };
}

const TARGETS = [
  {
    label: 'invoices',
    table: 'invoices',
    itemTable: 'invoice_items',
    fk: 'invoiceId',
    partyTable: 'customers',
    partyFk: 'customerId',
    // On a sale, the place of supply is the customer's state.
    interState: (tenantState, partyState) =>
      tenantState && partyState ? tenantState !== partyState : false,
    placeOfSupply: (tenantState, partyState) => partyState ?? tenantState,
  },
  {
    label: 'purchase invoices',
    table: 'purchase_invoices',
    itemTable: 'purchase_invoice_items',
    fk: 'purchaseInvoiceId',
    partyTable: 'vendors',
    partyFk: 'vendorId',
    // On a purchase, the place of supply is ours and the supplier is the
    // other state. Same comparison, opposite roles.
    interState: (tenantState, partyState) =>
      tenantState && partyState ? tenantState !== partyState : false,
    placeOfSupply: (tenantState) => tenantState,
  },
];

(async () => {
  console.log(
    APPLY
      ? '*** APPLY MODE: writing GST heads ***'
      : 'Dry run. No writes. Pass --apply to write.',
  );

  const tenants = await prisma.$queryRawUnsafe(
    `SELECT id, name, "stateCode", gstin FROM "tenants"`,
  );
  const tenantById = new Map(
    tenants.map((t) => [
      t.id,
      normState(t.stateCode) ?? stateFromGstin(t.gstin),
    ]),
  );

  let grandTotal = 0;
  let grandAssumed = 0;
  let mismatches = 0;

  for (const t of TARGETS) {
    const docs = await prisma.$queryRawUnsafe(
      `SELECT d.id, d."tenantId", d."taxAmount", d."isInterState",
              p."stateCode" AS party_state, p."gstin" AS party_gstin
       FROM "${t.table}" d
       LEFT JOIN "${t.partyTable}" p ON p.id = d."${t.partyFk}"`,
      // Soft-deleted documents are included deliberately. They can be restored
      // from the admin recycle bin, and a restored bill carrying a taxAmount
      // with zero GST heads is wrong data waiting to surface. Found on the
      // live run: one deleted invoice and one deleted purchase bill were
      // skipped by an earlier `WHERE "deletedAt" IS NULL` here.
    );

    let updated = 0;
    let assumed = 0;

    for (const doc of docs) {
      const tenantState = tenantById.get(doc.tenantId) ?? null;
      const partyState =
        normState(doc.party_state) ?? stateFromGstin(doc.party_gstin);

      const known = Boolean(tenantState && partyState);
      if (!known) assumed += 1;

      const interState = t.interState(tenantState, partyState);

      const items = await prisma.$queryRawUnsafe(
        `SELECT id, "taxRate", "taxAmount", "total"
         FROM "${t.itemTable}" WHERE "${t.fk}" = $1`,
        doc.id,
      );

      let headSum = 0;

      for (const item of items) {
        const heads = split(item.taxAmount, item.taxRate, interState);
        const taxableValue = r2(Number(item.total) - Number(item.taxAmount));
        headSum = r2(
          headSum + heads.cgstAmount + heads.sgstAmount + heads.igstAmount,
        );

        if (APPLY) {
          await prisma.$executeRawUnsafe(
            `UPDATE "${t.itemTable}"
             SET "taxableValue" = $1,
                 "cgstRate" = $2, "cgstAmount" = $3,
                 "sgstRate" = $4, "sgstAmount" = $5,
                 "igstRate" = $6, "igstAmount" = $7
             WHERE id = $8`,
            taxableValue,
            heads.cgstRate, heads.cgstAmount,
            heads.sgstRate, heads.sgstAmount,
            heads.igstRate, heads.igstAmount,
            item.id,
          );
        }
      }

      // The heads must add back to the document's own tax. A difference means
      // the stored line taxes do not sum to the document tax, which predates
      // this script and is worth seeing rather than silently absorbing.
      const docTax = r2(doc.taxAmount);
      if (items.length > 0 && Math.abs(headSum - docTax) > 0.005) {
        mismatches += 1;
        console.log(
          `  ! ${t.label} ${doc.id}: line heads sum to ${headSum} but the document tax is ${docTax}`,
        );
      }

      if (APPLY) {
        await prisma.$executeRawUnsafe(
          `UPDATE "${t.table}"
           SET "isInterState" = $1, "placeOfSupply" = COALESCE("placeOfSupply", $2)
           WHERE id = $3`,
          interState,
          t.placeOfSupply(tenantState, partyState),
          doc.id,
        );
      }

      updated += 1;
    }

    console.log(
      `  ${t.label}: ${APPLY ? 'updated' : 'would update'} ${updated}; ` +
        `${assumed} with an unknown place of supply (assumed intra-state)`,
    );

    grandTotal += updated;
    grandAssumed += assumed;
  }

  console.log('');
  console.log(
    `${APPLY ? 'Updated' : 'Would update'} ${grandTotal} document(s). ` +
      `${grandAssumed} assumed intra-state because a state code was missing.`,
  );

  if (mismatches > 0) {
    console.log(
      `\n${mismatches} document(s) whose line taxes do not sum to the document tax. ` +
        `Pre-existing, not caused by this script, but they will not reconcile in a return.`,
    );
  }

  if (!APPLY && grandTotal > 0) {
    console.log('\nRe-run with --apply to write.');
  }
})()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
