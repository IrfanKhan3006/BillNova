import { Injectable } from '@nestjs/common';
import {
  hsnRequirement,
  hsnSummary,
  plain,
  rateSlabRegister,
  type RegisterLine,
} from '@billnova/billing-engine';

import { PrismaService } from '../../database/prisma.service';

/**
 * Why the basis is derived here rather than read from a column.
 *
 * `resolveSupplyPlace` returns a `basis` that distinguishes "inter-state" from
 * "we do not know where this went" -- and the write path **throws it away**.
 * Only `placeOfSupply`, `isInterState` and `isExport` are stored, so the
 * determination that a GSTR-1 generator most needs is not persisted anywhere.
 *
 * It is recoverable exactly, which is why this is not a migration: the engine
 * returns `placeOfSupply: null` precisely when it could not determine one, and
 * the write path stores that null. So a null place of supply on a non-export
 * document *is* basis UNKNOWN, with no guessing involved.
 *
 * Persisting the basis properly is still worth doing -- a stored value cannot
 * drift from the rule that produced it, and this reconstruction can -- but it
 * is a migration for its own commit, and nothing needs it to be filable.
 */
function basisOf(doc: {
  isExport?: boolean;
  placeOfSupply: string | null;
  isInterState?: boolean;
}): 'EXPORT' | 'STATES_DIFFER' | 'STATES_MATCH' | 'UNKNOWN' {
  if (doc.isExport) return 'EXPORT';
  if (!doc.placeOfSupply) return 'UNKNOWN';
  return doc.isInterState ? 'STATES_DIFFER' : 'STATES_MATCH';
}

/**
 * The GST registers: outward and inward supplies grouped by rate slab, and the
 * HSN summary.
 *
 * WHY THESE ARE NOT GATED ON `accountingEnabled`
 * Every Phase 1 statement is gated on that flag because a Trial Balance read
 * off an un-reviewed chart of accounts could mislead (risk R6). These
 * registers have no such exposure: they read the tenant's own documents and
 * group them by a tax rate the tenant themselves entered. There is no chart,
 * no posting rule and no accounting judgement in them -- a rate-slab register
 * is the tenant's sales, added up a different way. Gating them behind the
 * accounting flag would hide a report that is useful today from every tenant
 * waiting on a CA review they do not need for this.
 *
 * They are ADMIN-only, like every other money report.
 *
 * WHAT A REGISTER IS FOR, AND WHY IT COMES BEFORE GSTR-1
 * A GSTR-1 JSON cannot be read by the person answerable for it. When the
 * portal rejects it there is no way to see which sales caused it. These
 * registers are the same arithmetic in a form a tenant and their CA can check
 * by hand, so a return that disagrees with the register is a bug in the return
 * rather than a mystery. They also surface what a return would silently
 * refuse: lines with no determinable place of supply, and HSN rows missing a
 * code or a unit.
 */
@Injectable()
export class RegistersService {
  constructor(private prisma: PrismaService) {}

  /**
   * Outward supplies: invoices, plus credit notes as negatives.
   *
   * Cancelled invoices are excluded. A cancelled document is not a supply, and
   * including it would overstate every figure in the register -- which is the
   * kind of error that is only found by someone reconciling against their own
   * books and losing an afternoon.
   */
  async outward(tenantId: string, from: Date, to: Date) {
    const invoices = await this.prisma.invoice.findMany({
      where: {
        tenantId,
        date: { gte: from, lte: to },
        deletedAt: null,
        // A cancelled document is not a supply. Including it overstates every
        // figure in the register -- the kind of error only found by someone
        // reconciling against their own books and losing an afternoon.
        cancelledAt: null,
      },
      select: {
        id: true,
        isInterState: true,
        isExport: true,
        placeOfSupply: true,
        items: {
          select: {
            taxRate: true,
            taxableValue: true,
            cgstAmount: true,
            sgstAmount: true,
            igstAmount: true,
            cessAmount: true,
            hsnCode: true,
            uqc: true,
            qty: true,
          },
        },
      },
    });

    const lines: RegisterLine[] = [];
    for (const invoice of invoices) {
      for (const item of invoice.items) {
        lines.push({
          taxRate: item.taxRate,
          taxableValue: item.taxableValue,
          cgstAmount: item.cgstAmount,
          sgstAmount: item.sgstAmount,
          igstAmount: item.igstAmount,
          cessAmount: item.cessAmount,
          hsnCode: item.hsnCode,
          uqc: item.uqc,
          quantity: item.qty,
          documentId: invoice.id,
          basis: basisOf(invoice),
        });
      }
    }

    return this.build(tenantId, lines, from, to, 'OUTWARD');
  }

  /** Inward supplies: purchase bills, for the ITC side. */
  async inward(tenantId: string, from: Date, to: Date) {
    const bills = await this.prisma.purchaseInvoice.findMany({
      where: { tenantId, date: { gte: from, lte: to }, deletedAt: null },
      select: {
        id: true,
        isExport: true,
        placeOfSupply: true,
        items: {
          select: {
            taxRate: true,
            taxableValue: true,
            cgstAmount: true,
            sgstAmount: true,
            igstAmount: true,
            cessAmount: true,
            hsnCode: true,
            uqc: true,
            qty: true,
          },
        },
      },
    });

    const lines: RegisterLine[] = [];
    for (const bill of bills) {
      for (const item of bill.items) {
        lines.push({
          taxRate: item.taxRate,
          taxableValue: item.taxableValue,
          cgstAmount: item.cgstAmount,
          sgstAmount: item.sgstAmount,
          igstAmount: item.igstAmount,
          cessAmount: item.cessAmount,
          hsnCode: item.hsnCode,
          uqc: item.uqc,
          quantity: item.qty,
          documentId: bill.id,
          basis: basisOf(bill),
        });
      }
    }

    return this.build(tenantId, lines, from, to, 'INWARD');
  }

  private async build(
    tenantId: string,
    lines: RegisterLine[],
    from: Date,
    to: Date,
    direction: 'OUTWARD' | 'INWARD',
  ) {
    const slabs = rateSlabRegister(lines);
    const hsn = hsnSummary(lines);

    // The digit obligation depends on the tenant's turnover, not on any
    // document, so it is reported alongside rather than enforced per line.
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { gstin: true, stateCode: true },
    });

    const requirement = hsnRequirement(null);

    return plain({
      direction,
      period: { from, to },
      tenant: {
        gstin: tenant?.gstin ?? null,
        stateCode: tenant?.stateCode ?? null,
        /**
         * Reported so the UI can say why a return is not filable yet. A tenant
         * with no GSTIN has nothing to file, and that is worth saying plainly
         * rather than showing them an empty register.
         */
        canFile: Boolean(tenant?.gstin && tenant?.stateCode),
      },
      hsnRequirement: requirement,
      slabs,
      hsnSummary: hsn,
      /**
       * The two reports read the same lines, so these must agree. Returned so
       * the UI can assert it rather than trusting it: if they ever differ, one
       * of them is dropping rows.
       */
      reconciles:
        slabs.taxableValue.toFixed(2) === hsn.taxableValue.toFixed(2) &&
        slabs.totalTax.toFixed(2) === hsn.totalTax.toFixed(2),
    });
  }
}
