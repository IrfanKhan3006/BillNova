import { BadRequestException, Injectable } from '@nestjs/common';
import {
  buildGstr1,
  buildGstr3b,
  plain,
  toPortalJson,
  type Gstr1Document,
  type RegisterLine,
} from '@billnova/billing-engine';

import { PrismaService } from '../../database/prisma.service';

/**
 * GSTR-1 from the tenant's own documents.
 *
 * The arithmetic and every filing decision live in `billing-engine/gstr1.ts`,
 * which is pure and has 27 tests on it. This class does one job: select the
 * right documents for a period and shape them for the engine. That split is
 * the same one `splitTax` and `PostingService` already use, and the reason is
 * the same -- a return's rules are statutory and must be testable without a
 * database.
 */
@Injectable()
export class Gstr1Service {
  constructor(private prisma: PrismaService) {}

  async build(tenantId: string, from: Date, to: Date) {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        gstin: true,
        stateCode: true,
        compositionScheme: true,
      },
    });

    if (!tenant?.gstin) {
      throw new BadRequestException(
        'This business has no GSTIN on record, so there is no GSTR-1 to file. Add it in Business settings.',
      );
    }

    // A composition dealer files CMP-08 and never GSTR-1, and must not charge
    // GST on an invoice at all. Producing an empty GSTR-1 for them would look
    // like a working return for a filing they are not making.
    if (tenant.compositionScheme) {
      throw new BadRequestException(
        'This business is registered under the composition scheme, which files CMP-08 quarterly rather than GSTR-1.',
      );
    }

    const documents: Gstr1Document[] = [];

    const invoices = await this.prisma.invoice.findMany({
      where: {
        tenantId,
        date: { gte: from, lte: to },
        deletedAt: null,
        // A cancelled invoice is not a supply. Filing one overstates the
        // return and the tax due on it.
        cancelledAt: null,
      },
      select: {
        id: true,
        invoiceNumber: true,
        date: true,
        totalAmount: true,
        placeOfSupply: true,
        placeOfSupplyBasis: true,
        isInterState: true,
        isExport: true,
        reverseCharge: true,
        supplyType: true,
        customer: { select: { name: true, gstin: true } },
        items: { select: LINE_SELECT },
      },
    });

    for (const inv of invoices) {
      documents.push({
        id: inv.id,
        number: inv.invoiceNumber,
        date: inv.date,
        recipientGstin: inv.customer?.gstin ?? null,
        recipientName: inv.customer?.name ?? null,
        placeOfSupply: inv.placeOfSupply,
        placeOfSupplyBasis: inv.placeOfSupplyBasis as Gstr1Document['placeOfSupplyBasis'],
        isInterState: inv.isInterState,
        isExport: inv.isExport,
        reverseCharge: inv.reverseCharge,
        supplyType: inv.supplyType,
        totalAmount: inv.totalAmount,
        lines: toLines(inv.id, inv.items),
        kind: 'INVOICE',
      });
    }

    // Credit notes are GSTR-1 documents in their own right (table 9B). A
    // return that leaves them out overstates outward supply by exactly the
    // value of every return the tenant accepted.
    const creditNotes = await this.prisma.creditNote.findMany({
      where: { tenantId, date: { gte: from, lte: to }, deletedAt: null },
      select: {
        id: true,
        creditNoteNumber: true,
        date: true,
        totalAmount: true,
        placeOfSupply: true,
        placeOfSupplyBasis: true,
        isInterState: true,
        isExport: true,
        reverseCharge: true,
        supplyType: true,
        originalInvoiceNumber: true,
        originalInvoiceDate: true,
        customer: { select: { name: true, gstin: true } },
        items: { select: LINE_SELECT },
      },
    });

    for (const note of creditNotes) {
      documents.push({
        id: note.id,
        number: note.creditNoteNumber,
        date: note.date,
        recipientGstin: note.customer?.gstin ?? null,
        recipientName: note.customer?.name ?? null,
        placeOfSupply: note.placeOfSupply,
        placeOfSupplyBasis: note.placeOfSupplyBasis as Gstr1Document['placeOfSupplyBasis'],
        isInterState: note.isInterState,
        isExport: note.isExport,
        reverseCharge: note.reverseCharge,
        supplyType: note.supplyType,
        totalAmount: note.totalAmount,
        lines: toLines(note.id, note.items),
        kind: 'CREDIT_NOTE',
        originalNumber: note.originalInvoiceNumber,
        originalDate: note.originalInvoiceDate,
      });
    }

    const gstr1 = buildGstr1({
      gstin: tenant.gstin,
      stateCode: tenant.stateCode,
      from,
      to,
      documents,
    });

    return plain({
      ...gstr1,
      /**
       * The filing period as the portal spells it: mmyyyy. Derived from the
       * period's start, because a return covers one month and a range that
       * straddles two is a caller error rather than something to average.
       */
      fp: `${String(from.getMonth() + 1).padStart(2, '0')}${from.getFullYear()}`,
    });
  }

  /**
   * GSTR-3B for the same period.
   *
   * It is built FROM the GSTR-1 rather than from documents again, so the two
   * returns cannot drift: a mismatch between them is the commonest notice an
   * Indian SMB receives, and two code paths adding up the same invoices will
   * eventually disagree about a filter or a cancelled document.
   *
   * The credit side comes from purchase bills, which GSTR-1 never sees. No
   * eligibility judgement is made here -- blocked credits under section 17(5)
   * are a decision about the purchase, not arithmetic, so until there is a
   * field recording it every bill's credit is taken as available and the
   * reversal list is empty. That is visible in the return rather than hidden:
   * table 4(B) reads zero and a tenant with blocked credits will see it.
   */
  async gstr3b(tenantId: string, from: Date, to: Date) {
    const gstr1 = await this.build(tenantId, from, to);

    const bills = await this.prisma.purchaseInvoice.findMany({
      where: { tenantId, date: { gte: from, lte: to }, deletedAt: null },
      select: { id: true, itcEligible: true, items: { select: LINE_SELECT } },
    });

    // Table 4(A) is every rupee of tax suppliers charged, because that is what
    // the portal auto-populates from GSTR-2B and what a mismatch is measured
    // against. Credit blocked by s.17(5) is not left out of it -- it is
    // declared and then reversed in 4(B)(1), which is the format the portal
    // actually asks for. Netting it out of 4(A) instead would make the return
    // disagree with 2B by exactly the blocked amount and invite the notice
    // this is meant to avoid.
    const inwardLines = bills.flatMap((bill) => toLines(bill.id, bill.items));

    // 4(B)(1): the blocked portion.
    //
    // This is also what reconciles the return to the books. The ledger never
    // debits input tax for a blocked bill -- `purchaseInvoiceDoc` folds that
    // tax into Purchases, because it is cost and not a receivable -- so the
    // Input CGST/SGST/IGST balances equal 4(C), the net, and not 4(A). Two
    // different figures for two different questions: what was charged, and
    // what is actually claimable.
    const reversalLines = bills
      .filter((bill) => bill.itcEligible === false)
      .flatMap((bill) => toLines(bill.id, bill.items));

    return plain(
      buildGstr3b({ gstr1: gstr1 as never, inwardLines, reversalLines }),
    );
  }

  /** The same return, as the JSON the offline utility validates. */
  async portalJson(tenantId: string, from: Date, to: Date) {
    const built = await this.build(tenantId, from, to);
    const fp = built.fp as string;
    return toPortalJson(built as never, { fp });
  }
}

const LINE_SELECT = {
  taxRate: true,
  taxableValue: true,
  cgstAmount: true,
  sgstAmount: true,
  igstAmount: true,
  cessAmount: true,
  hsnCode: true,
  uqc: true,
  qty: true,
} as const;

function toLines(
  documentId: string,
  items: readonly {
    taxRate: unknown;
    taxableValue: unknown;
    cgstAmount: unknown;
    sgstAmount: unknown;
    igstAmount: unknown;
    cessAmount: unknown;
    hsnCode: string | null;
    uqc: string | null;
    qty: unknown;
  }[],
): RegisterLine[] {
  return items.map((item) => ({
    taxRate: item.taxRate as never,
    taxableValue: item.taxableValue as never,
    cgstAmount: item.cgstAmount as never,
    sgstAmount: item.sgstAmount as never,
    igstAmount: item.igstAmount as never,
    cessAmount: item.cessAmount as never,
    hsnCode: item.hsnCode,
    uqc: item.uqc,
    quantity: item.qty as never,
    documentId,
  }));
}
