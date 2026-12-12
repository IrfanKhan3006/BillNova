import { compare, sum } from '@billnova/billing-engine';

import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { PostingService } from '../accounting/posting.service';
import { creditNoteDoc } from '../accounting/document-posting';
import { FiscalYearService } from '../fiscal-years/fiscal-year.service';
import {
  generateDocumentNumber,
  computeDocumentTotals,
  ensureShareToken,
  resolveDocumentGst,
} from '../../common/utils/document-number.util';

const TENANT_HEADER = {
  name: true,
  gstin: true,
  address: true,
  phone: true,
  email: true,
  logoUrl: true,
  stateCode: true,
};

/**
 * Credit notes: the GST document that reduces what a customer owes us, raised
 * for a sales return, a rate difference, a post-sale discount or a
 * cancellation.
 *
 * A note is harmless while it is a DRAFT. Issuing it is what moves money and
 * stock, and that is deliberately a separate step so a mistake can be fixed
 * before anything touches the ledger.
 */
@Injectable()
export class CreditNotesService {
  constructor(
    private prisma: PrismaService,
    private fiscalYears: FiscalYearService,
    private posting: PostingService,
  ) {}

  async list(
    tenantId: string,
    customerId?: string,
    status?: any,
    search?: string,
  ) {
    const where: any = { tenantId, deletedAt: null };

    if (customerId) where.customerId = customerId;
    if (status) where.status = status;

    if (search && search.trim()) {
      const q = search.trim();
      where.OR = [
        { creditNoteNumber: { contains: q, mode: 'insensitive' } },
        { originalInvoiceNumber: { contains: q, mode: 'insensitive' } },
        { customer: { name: { contains: q, mode: 'insensitive' } } },
      ];
    }

    return this.prisma.creditNote.findMany({
      where,
      include: {
        customer: true,
        items: true,
        invoice: { select: { id: true, invoiceNumber: true } },
      },
      orderBy: { date: 'desc' },
    });
  }

  async findOne(tenantId: string, id: string) {
    const note = await this.prisma.creditNote.findFirst({
      where: { id, tenantId, deletedAt: null },
      include: {
        customer: true,
        items: { include: { product: true } },
        invoice: {
          select: {
            id: true,
            invoiceNumber: true,
            date: true,
            status: true,
            totalAmount: true,
            amountDue: true,
          },
        },
        tenant: { select: TENANT_HEADER },
      },
    });

    if (!note) {
      throw new NotFoundException('Credit note not found.');
    }

    return note;
  }

  async create(tenantId: string, data: any, createdById?: string) {
    const { customerId, items } = data;

    if (!items || items.length === 0) {
      throw new BadRequestException('Credit note items are required.');
    }

    const customer = await this.prisma.customer.findFirst({
      where: { id: customerId, tenantId, deletedAt: null },
    });
    if (!customer) {
      throw new NotFoundException('Customer not found.');
    }

    return this.prisma.$transaction(async (tx) =>
      this.createWithin(tx, tenantId, data, createdById),
    );
  }

  /**
   * Invoice → Credit Note. Copies the billed lines across so a full return is
   * one click, and snapshots the bill's number and date for the GST reference
   * on the printed note.
   *
   * `items` in `overrides` replaces the copied lines, which is how a partial
   * return is raised: send only the lines (and quantities) coming back.
   */
  async createFromInvoice(
    tenantId: string,
    invoiceId: string,
    overrides: any = {},
    createdById?: string,
  ) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { id: invoiceId, tenantId, deletedAt: null },
      include: { items: true },
    });

    if (!invoice) {
      throw new NotFoundException('Bill not found.');
    }
    if (invoice.status === 'DRAFT') {
      throw new BadRequestException(
        'A draft bill cannot be credited. Send the bill first, or edit it instead.',
      );
    }
    if (invoice.items.length === 0) {
      throw new BadRequestException('This bill has no items to credit.');
    }

    const items =
      Array.isArray(overrides.items) && overrides.items.length > 0
        ? overrides.items
        : invoice.items.map((item) => ({
            productId: item.productId,
            name: item.name,
            qty: item.qty,
            price: item.price,
            taxRate: item.taxRate,
            discountRate: item.discountRate,
            hsnCode: item.hsnCode,
          }));

    return this.prisma.$transaction(async (tx) =>
      this.createWithin(
        tx,
        tenantId,
        {
          customerId: invoice.customerId,
          invoiceId: invoice.id,
          date: overrides.date,
          status: overrides.status,
          reason: overrides.reason,
          reasonNote: overrides.reasonNote,
          restock: overrides.restock,
          notes: overrides.notes,
          items,
        },
        createdById,
      ),
    );
  }

  /**
   * Issue the note: this is the step that credits the customer and, for a
   * return, puts the goods back into stock. Kept separate from creating the
   * note so a mistake can be fixed while it is still a draft.
   */
  async issue(tenantId: string, id: string) {
    const note = await this.prisma.creditNote.findFirst({
      where: { id, tenantId, deletedAt: null },
      include: { items: true },
    });

    if (!note) {
      throw new NotFoundException('Credit note not found.');
    }
    if (note.status === 'ISSUED') {
      throw new BadRequestException(
        'This credit note has already been issued.',
      );
    }
    if (note.status === 'CANCELLED') {
      throw new BadRequestException(
        'A cancelled credit note cannot be issued.',
      );
    }
    if (note.items.length === 0) {
      throw new BadRequestException('This credit note has no items.');
    }

    return this.prisma.$transaction(async (tx) => {
      const tenant = await tx.tenant.findUnique({ where: { id: tenantId } });
      return this.issueWithin(tx, tenantId, note, tenant);
    });
  }

  /**
   * Cancel the note, reversing precisely the effects that were applied when it
   * was issued — never more. A note cancelled while still a draft simply
   * changes status.
   */
  async cancel(tenantId: string, id: string) {
    const note = await this.prisma.creditNote.findFirst({
      where: { id, tenantId, deletedAt: null },
      include: { items: true },
    });

    if (!note) {
      throw new NotFoundException('Credit note not found.');
    }
    if (note.status === 'CANCELLED') {
      throw new BadRequestException('This credit note is already cancelled.');
    }

    // Cancelling reverses stock and the customer's balance, so it is a write
    // into the note's own period.
    await this.fiscalYears.assertPeriodOpen(tenantId, note.date, 'credit note');

    return this.prisma.$transaction(async (tx) => {
      const tenant = await tx.tenant.findUnique({ where: { id: tenantId } });

      if (note.stockApplied) {
        await this.moveStock(tx, tenantId, note.items, tenant, 'out');
      }

      if (note.ledgerApplied) {
        await tx.customer.update({
          where: { id: note.customerId },
          data: { outstandingBalance: { increment: note.totalAmount } },
        });

        if (note.invoiceId && compare(note.appliedToInvoice, 0) > 0) {
          const invoice = await tx.invoice.findUnique({
            where: { id: note.invoiceId },
          });

          if (invoice) {
            const amountDue = sum(invoice.amountDue, note.appliedToInvoice);
            await tx.invoice.update({
              where: { id: invoice.id },
              data: {
                amountDue,
                status:
                  invoice.status === 'PAID' && compare(amountDue, 0) > 0
                    ? compare(invoice.amountPaid, 0) > 0
                      ? 'PARTIALLY_PAID'
                      : 'SENT'
                    : invoice.status,
              },
            });
          }
        }
      }

      // The note comes out of the books by reversal, dated to the note's own
      // date -- which the period lock above has already confirmed is open --
      // so the Day Book keeps showing that the credit was raised and undone.
      await this.posting.reverseDocument(tx, {
        tenantId,
        sourceType: 'CREDIT_NOTE',
        sourceId: note.id,
        date: note.date,
        narration: `${note.creditNoteNumber} cancelled`,
      });

      return tx.creditNote.update({
        where: { id: note.id },
        data: {
          status: 'CANCELLED',
          stockApplied: false,
          ledgerApplied: false,
          appliedToInvoice: 0,
        },
        include: { items: true, customer: true },
      });
    });
  }

  async update(tenantId: string, id: string, data: any) {
    const existing = await this.prisma.creditNote.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
    if (!existing) {
      throw new NotFoundException('Credit note not found.');
    }
    if (existing.status !== 'DRAFT') {
      throw new BadRequestException(
        'Only a draft credit note can be edited. Cancel it and raise a new one instead.',
      );
    }

    // Both ends of the move have to be in an open period.
    await this.fiscalYears.assertPeriodOpenForEdit(
      tenantId,
      existing.date,
      data.date !== undefined ? new Date(data.date) : null,
      'credit note',
    );

    return this.prisma.$transaction(async (tx) => {
      const scalarUpdate: any = {};

      if (data.date !== undefined) scalarUpdate.date = new Date(data.date);
      if (data.reason !== undefined) scalarUpdate.reason = data.reason;
      if (data.restock !== undefined)
        scalarUpdate.restock = Boolean(data.restock);
      for (const field of ['reasonNote', 'notes']) {
        if (data[field] !== undefined) {
          scalarUpdate[field] = data[field]?.trim() || null;
        }
      }

      if (Array.isArray(data.items) && data.items.length > 0) {
        const products = await this.loadProducts(tx, tenantId, data.items);
        // Reused, not re-derived: the note still has to mirror the tax the
        // bill charged.
        const totals = computeDocumentTotals(
          data.items,
          (item) => products.get(String(item.productId || '')) || null,
          data.discountAmount,
          'salesPrice',
          existing.isInterState,
        );

        await tx.creditNoteItem.deleteMany({ where: { creditNoteId: id } });

        scalarUpdate.subTotal = totals.subTotal;
        scalarUpdate.taxAmount = totals.taxAmount;
        scalarUpdate.discountAmount = totals.discountAmount;
        scalarUpdate.roundOff = totals.roundOff;
        scalarUpdate.totalAmount = totals.totalAmount;
        scalarUpdate.items = { create: totals.items };
      }

      return tx.creditNote.update({
        where: { id },
        data: scalarUpdate,
        include: { items: true, customer: true },
      });
    });
  }

  async remove(tenantId: string, id: string) {
    const existing = await this.prisma.creditNote.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
    if (!existing) {
      throw new NotFoundException('Credit note not found.');
    }
    if (existing.status === 'ISSUED') {
      throw new BadRequestException(
        'An issued credit note cannot be deleted. Cancel it instead, so the credit is reversed.',
      );
    }

    await this.prisma.creditNote.update({
      where: { id },
      data: { deletedAt: new Date() },
    });

    return { message: 'Credit note deleted.' };
  }

  /** Public share token for the WhatsApp link, created on first share. */
  async ensureShareToken(tenantId: string, id: string) {
    return ensureShareToken(
      this.prisma.creditNote,
      tenantId,
      id,
      'Credit note not found.',
    );
  }

  /** Unauthenticated lookup for the public credit note page. */
  async findByShareToken(shareToken: string) {
    const note = await this.prisma.creditNote.findFirst({
      where: { shareToken, deletedAt: null },
      select: {
        creditNoteNumber: true,
        date: true,
        status: true,
        reason: true,
        reasonNote: true,
        subTotal: true,
        taxAmount: true,
        discountAmount: true,
        totalAmount: true,
        originalInvoiceNumber: true,
        originalInvoiceDate: true,
        notes: true,
        customer: {
          select: { name: true, phone: true, address: true, gstin: true },
        },
        items: {
          select: {
            name: true,
            description: true,
            qty: true,
            price: true,
            taxRate: true,
            discountRate: true,
            hsnCode: true,
            total: true,
          },
        },
        tenant: {
          select: {
            name: true,
            address: true,
            phone: true,
            email: true,
            gstin: true,
            logoUrl: true,
          },
        },
      },
    });

    if (!note) {
      throw new NotFoundException(
        'Credit note not found or no longer available.',
      );
    }

    return { kind: 'CREDIT_NOTE' as const, ...note };
  }

  private async createWithin(
    tx: any,
    tenantId: string,
    data: any,
    createdById?: string,
  ) {
    // Refuse a document dated into a closed period before anything is
    // numbered or written. This is the single funnel for both the plain create
    // and the convert-from path, so neither can bypass it.
    await this.fiscalYears.assertPeriodOpen(
      tenantId,
      data.date ? new Date(data.date) : new Date(),
      'credit note',
    );

    const tenant = await tx.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) {
      throw new NotFoundException('Tenant profile not found.');
    }

    // Resolved here rather than in `create`, because this method is the funnel
    // for the convert-from-invoice path too and that one never loaded it.
    const customer = await tx.customer.findFirst({
      where: { id: data.customerId, tenantId, deletedAt: null },
      select: { id: true, gstin: true, stateCode: true },
    });
    if (!customer) {
      throw new NotFoundException('Customer not found.');
    }

    // Snapshot the bill reference GST requires, so it survives the bill later
    // being edited or renumbered.
    let invoiceId: string | null = null;
    let originalInvoiceNumber: string | null = null;
    let originalInvoiceDate: Date | null = null;

    if (data.invoiceId) {
      const invoice = await tx.invoice.findFirst({
        where: { id: data.invoiceId, tenantId, deletedAt: null },
        select: {
          id: true,
          invoiceNumber: true,
          date: true,
          totalAmount: true,
        },
      });
      if (!invoice) {
        throw new NotFoundException('The bill being credited was not found.');
      }
      invoiceId = invoice.id;
      originalInvoiceNumber = invoice.invoiceNumber;
      originalInvoiceDate = invoice.date;
    }

    const { documentNumber } = await generateDocumentNumber(tx, tenantId, {
      delegate: tx.creditNote,
      numberField: 'creditNoteNumber',
      counterField: 'creditNoteCounter',
      prefix: tenant.creditNotePrefix || 'CN',
      currentCounter: tenant.creditNoteCounter || 0,
      seriesType: 'CREDIT_NOTE',
    });

    // A credit note is a GSTR-1 document in its own right (table 9B), so its
    // place of supply and tax split have to be determined exactly as the
    // bill's were -- not left to the intra-state default.
    //
    // When the note credits a bill, the bill's own determination is inherited
    // rather than re-derived. A note must reverse the tax the bill charged; if
    // the customer's state code changed between the two, re-deriving would
    // credit IGST against an invoice that charged CGST+SGST, and the pair would
    // not net to zero in either the ledger or the return.
    const credited = invoiceId
      ? await tx.invoice.findUnique({
          where: { id: invoiceId },
          select: {
            isInterState: true,
            placeOfSupply: true,
            placeOfSupplyBasis: true,
            isExport: true,
            supplyType: true,
          },
        })
      : null;

    const gst = resolveDocumentGst({
      tenant,
      party: customer,
      placeOfSupply:
        credited?.placeOfSupply ?? data.placeOfSupply ?? null,
      isExport: credited?.isExport ?? Boolean(data.isExport),
    });

    const isInterState = credited
      ? credited.isInterState
      : gst.isInterState;

    // The basis is inherited for the same reason isInterState is: a note must
    // reverse what the bill charged. Inheriting UNKNOWN is deliberate -- if the
    // bill's place of supply was never determined, the note's is not either,
    // and a return must refuse the pair together rather than file one of them.
    const placeOfSupplyBasis = credited
      ? credited.placeOfSupplyBasis
      : gst.basis;

    const products = await this.loadProducts(tx, tenantId, data.items);
    const totals = computeDocumentTotals(
      data.items,
      (item) => products.get(String(item.productId || '')) || null,
      data.discountAmount,
      'salesPrice',
      isInterState,
    );

    const documentGst = gst.withTotal(totals.totalAmount);

    // A note cannot credit more than the bill it is raised against.
    if (invoiceId) {
      const invoice = await tx.invoice.findUnique({
        where: { id: invoiceId },
        select: { totalAmount: true },
      });
      // `invoice.totalAmount + 1` concatenated rather than added -- a Decimal
      // reads as a string under `+` -- so a 500.00 bill produced "5001" and
      // the guard let a note of up to 5001 through. The rupee of tolerance is
      // for the grand total's own rounding.
      if (
        invoice &&
        compare(totals.totalAmount, sum(invoice.totalAmount, 1)) > 0
      ) {
        throw new BadRequestException(
          'A credit note cannot be raised for more than the value of the bill it credits.',
        );
      }
    }

    const note = await tx.creditNote.create({
      data: {
        tenantId,
        customerId: data.customerId,
        invoiceId,
        createdById,
        creditNoteNumber: documentNumber,
        date: data.date ? new Date(data.date) : new Date(),
        status: 'DRAFT',
        reason: data.reason || 'SALES_RETURN',
        reasonNote: data.reasonNote?.trim() || null,
        restock: data.restock === undefined ? true : Boolean(data.restock),
        originalInvoiceNumber,
        originalInvoiceDate,
        subTotal: totals.subTotal,
        taxAmount: totals.taxAmount,
        discountAmount: totals.discountAmount,
        // `computeDocumentTotals` already rounds the grand total to the rupee
        // and returns the difference as `roundOff`, so the extra
        // `Math.round` that used to be here rounded an already-rounded number
        // and discarded the record of the difference. Storing `roundOff` is
        // what lets the note's Round Off posting balance.
        roundOff: totals.roundOff,
        totalAmount: totals.totalAmount,

        placeOfSupply: documentGst.placeOfSupply,
        supplyType: credited?.supplyType ?? documentGst.supplyType,
        isInterState,
        placeOfSupplyBasis,
        isExport: documentGst.isExport,
        reverseCharge: Boolean(data.reverseCharge),

        notes: data.notes?.trim() || null,
        items: { create: totals.items },
      },
      include: { items: true, customer: true },
    });

    // Issuing straight away is offered for the common case where the return is
    // already agreed; it runs the same code path as issuing it later.
    if (data.status === 'ISSUED') {
      return this.issueWithin(tx, tenantId, note, tenant);
    }

    return note;
  }

  /**
   * The ledger and stock side of issuing, usable inside an existing
   * transaction. `issue()` is the entry point for a note already saved.
   */
  private async issueWithin(tx: any, tenantId: string, note: any, tenant: any) {
    if (note.restock) {
      await this.moveStock(tx, tenantId, note.items, tenant, 'in');
    }

    await tx.customer.update({
      where: { id: note.customerId },
      data: { outstandingBalance: { decrement: note.totalAmount } },
    });

    let appliedToInvoice = 0;
    if (note.invoiceId) {
      const invoice = await tx.invoice.findUnique({
        where: { id: note.invoiceId },
      });

      if (invoice && invoice.status !== 'DRAFT' && invoice.status !== 'VOID') {
        appliedToInvoice = Math.min(note.totalAmount, invoice.amountDue);
        const amountDue = invoice.amountDue - appliedToInvoice;

        await tx.invoice.update({
          where: { id: invoice.id },
          data: {
            amountDue,
            status:
              amountDue === 0
                ? 'PAID'
                : invoice.amountPaid > 0
                  ? 'PARTIALLY_PAID'
                  : invoice.status,
          },
        });
      }
    }

    // The note, in the books. Issued only -- a draft note is a proposal, and
    // stock and the party balance are gated on the same transition, so the
    // ledger follows the one event rather than inventing a second.
    //
    // `note` is re-read rather than used as passed: `issueWithin` is reached
    // both from a fresh create and from `issue()` on a saved note, and only a
    // re-read is guaranteed to carry the stored GST heads the posting needs.
    const forPosting = await tx.creditNote.findUnique({
      where: { id: note.id },
      include: { items: true },
    });

    await this.posting.postDocumentSoftly(tx, {
      tenantId,
      doc: creditNoteDoc(forPosting),
      strict: await this.posting.isStrict(tx, tenantId),
    });

    return tx.creditNote.update({
      where: { id: note.id },
      data: {
        status: 'ISSUED',
        stockApplied: Boolean(note.restock),
        ledgerApplied: true,
        appliedToInvoice,
      },
      include: { items: true, customer: true },
    });
  }

  /**
   * Stock movement for the note's lines. 'in' for a return coming back,
   * 'out' to reverse it. Services and tenants that do not track inventory are
   * skipped, exactly as the invoice service skips them.
   */
  private async moveStock(
    tx: any,
    tenantId: string,
    items: any[],
    tenant: any,
    direction: 'in' | 'out',
  ) {
    if (!tenant?.trackInventory) return;

    for (const item of items) {
      if (!item.productId) continue;

      const product = await tx.product.findFirst({
        where: { id: item.productId, tenantId, deletedAt: null },
        select: { id: true, isService: true },
      });
      if (!product || product.isService) continue;

      const qty = Math.max(0, Math.round(Number(item.qty) || 0));
      if (qty === 0) continue;

      await tx.product.update({
        where: { id: product.id },
        data:
          direction === 'in'
            ? { stock: { increment: qty } }
            : { stock: { decrement: qty } },
      });
    }
  }

  private async loadProducts(tx: any, tenantId: string, items: any[]) {
    const ids = items
      .map((item) => String(item.productId || '').trim())
      .filter((id) => id !== '');

    if (ids.length === 0) return new Map<string, any>();

    const products = await tx.product.findMany({
      where: { id: { in: ids }, tenantId, deletedAt: null },
    });

    return new Map<string, any>(products.map((p: any) => [p.id, p]));
  }
}
