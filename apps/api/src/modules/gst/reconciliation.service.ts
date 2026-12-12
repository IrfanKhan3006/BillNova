import { BadRequestException, Injectable } from '@nestjs/common';
import {
  plain,
  reconcileGstr2b,
  type BookBill,
  type Gstr2bRow,
} from '@billnova/billing-engine';

import { PrismaService } from '../../database/prisma.service';

/**
 * GSTR-2B reconciliation against the tenant's purchase bills.
 *
 * The matching lives in the engine, pure and tested. This selects the bills
 * for a period and normalises whatever the portal's download looks like.
 *
 * ON THE SHAPE OF THE UPLOAD
 * The portal gives 2B as JSON (and as Excel). The JSON nests invoices under
 * each supplier's GSTIN, which is why `parsePortal2b` flattens rather than
 * mapping one-to-one. It is written defensively on purpose: this is the one
 * input in the whole phase that comes from outside and is not under our
 * control, so a missing key must produce a clear error rather than a run of
 * NaNs that silently reconcile to zero.
 */
@Injectable()
export class ReconciliationService {
  constructor(private prisma: PrismaService) {}

  async reconcile(
    tenantId: string,
    from: Date,
    to: Date,
    portalPayload: unknown,
  ) {
    const portalRows = parsePortal2b(portalPayload);

    const bills = await this.prisma.purchaseInvoice.findMany({
      where: { tenantId, date: { gte: from, lte: to }, deletedAt: null },
      select: {
        id: true,
        purchaseNumber: true,
        billNumber: true,
        date: true,
        subTotal: true,
        vendor: { select: { gstin: true, name: true } },
        items: {
          select: {
            taxableValue: true,
            igstAmount: true,
            cgstAmount: true,
            sgstAmount: true,
            cessAmount: true,
          },
        },
      },
    });

    const bookBills: BookBill[] = bills.map((b) => {
      const totals = b.items.reduce(
        (acc, item) => ({
          taxableValue: acc.taxableValue + Number(item.taxableValue),
          igstAmount: acc.igstAmount + Number(item.igstAmount),
          cgstAmount: acc.cgstAmount + Number(item.cgstAmount),
          sgstAmount: acc.sgstAmount + Number(item.sgstAmount),
          cessAmount: acc.cessAmount + Number(item.cessAmount),
        }),
        { taxableValue: 0, igstAmount: 0, cgstAmount: 0, sgstAmount: 0, cessAmount: 0 },
      );

      return {
        id: b.id,
        supplierGstin: b.vendor?.gstin ?? null,
        supplierName: b.vendor?.name ?? null,
        // The SUPPLIER's number, not ours. Matching on our internal
        // purchaseNumber would match nothing: the portal only ever knows the
        // number the supplier issued.
        invoiceNumber: b.billNumber ?? b.purchaseNumber,
        invoiceDate: b.date,
        ...totals,
      };
    });

    const result = reconcileGstr2b(bookBills, portalRows);

    return plain({
      period: { from, to },
      portalRowCount: portalRows.length,
      billCount: bookBills.length,
      ...result,
    });
  }
}

/**
 * Flattens the portal's 2B JSON into rows.
 *
 * Accepts either the raw portal shape (`{ docdata: { b2b: [{ ctin, inv: [] }] } }`)
 * or a flat array, because people will paste both. Anything else is refused
 * with a message naming what was expected -- a silent empty reconciliation
 * would read as "everything matched", which is the most dangerous possible
 * outcome of a failed import.
 */
export function parsePortal2b(payload: unknown): Gstr2bRow[] {
  if (payload === null || payload === undefined) {
    throw new BadRequestException('No GSTR-2B data was supplied.');
  }

  if (Array.isArray(payload)) {
    return payload.map((row, i) => normaliseRow(row, `row ${i + 1}`));
  }

  const obj = payload as Record<string, any>;
  const b2b = obj?.docdata?.b2b ?? obj?.b2b;

  if (!Array.isArray(b2b)) {
    throw new BadRequestException(
      'This does not look like a GSTR-2B download. Expected a "docdata.b2b" array, or a flat array of invoices.',
    );
  }

  const rows: Gstr2bRow[] = [];
  for (const supplier of b2b) {
    const ctin = String(supplier?.ctin ?? '').trim();
    const invoices = Array.isArray(supplier?.inv) ? supplier.inv : [];
    for (const inv of invoices) {
      rows.push(
        normaliseRow(
          {
            supplierGstin: ctin,
            supplierName: supplier?.trdnm ?? null,
            invoiceNumber: inv?.inum,
            invoiceValue: inv?.val,
            placeOfSupply: inv?.pos,
            itcEligible: inv?.itcavl === undefined ? null : inv.itcavl === 'Y',
            taxableValue: inv?.txval ?? sumItems(inv, 'txval'),
            igstAmount: inv?.iamt ?? sumItems(inv, 'iamt'),
            cgstAmount: inv?.camt ?? sumItems(inv, 'camt'),
            sgstAmount: inv?.samt ?? sumItems(inv, 'samt'),
            cessAmount: inv?.csamt ?? sumItems(inv, 'csamt'),
          },
          `invoice ${inv?.inum ?? '(unnamed)'} of ${ctin}`,
        ),
      );
    }
  }

  return rows;
}

/**
 * Some 2B payloads put the tax on the invoice, others only inside `items`.
 * Summing the items is not a fallback so much as the other half of the
 * format.
 */
function sumItems(inv: any, key: string): number {
  const items = Array.isArray(inv?.items) ? inv.items : [];
  return items.reduce((acc: number, item: any) => acc + Number(item?.[key] ?? 0), 0);
}

function normaliseRow(raw: any, where: string): Gstr2bRow {
  const gstin = String(raw?.supplierGstin ?? raw?.ctin ?? '').trim().toUpperCase();
  const invoiceNumber = String(raw?.invoiceNumber ?? raw?.inum ?? '').trim();

  if (!gstin || !invoiceNumber) {
    throw new BadRequestException(
      `A GSTR-2B row is missing its supplier GSTIN or invoice number (${where}).`,
    );
  }

  const n = (v: unknown) => {
    const parsed = Number(v ?? 0);
    if (!Number.isFinite(parsed)) {
      // A NaN here would reconcile to zero and read as a match.
      throw new BadRequestException(
        `A GSTR-2B row carries a non-numeric amount (${where}).`,
      );
    }
    return parsed;
  };

  return {
    supplierGstin: gstin,
    supplierName: raw?.supplierName ?? null,
    invoiceNumber,
    invoiceValue: n(raw?.invoiceValue),
    taxableValue: n(raw?.taxableValue),
    igstAmount: n(raw?.igstAmount),
    cgstAmount: n(raw?.cgstAmount),
    sgstAmount: n(raw?.sgstAmount),
    cessAmount: n(raw?.cessAmount),
    placeOfSupply: raw?.placeOfSupply ?? null,
    itcEligible: raw?.itcEligible ?? null,
  };
}
