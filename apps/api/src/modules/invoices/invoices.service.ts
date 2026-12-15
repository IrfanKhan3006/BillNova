import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import * as crypto from 'crypto';

import {
  atLeastZero,
  compare,
  isZero,
  min,
  money,
  subtract,
  sum,
} from '@billnova/billing-engine';

import {
  ComputedLine,
  computeDocumentTotals,
  generateDocumentNumber,
  loadProductMap,
  resolveDocumentGst,
} from '../../common/utils/document-number.util';
import { PrismaService } from '../../database/prisma.service';
import { PostingService } from '../accounting/posting.service';
import {
  invoicePosts,
  salesInvoiceDoc,
} from '../accounting/document-posting';
import { FiscalYearService } from '../fiscal-years/fiscal-year.service';
import { StockService } from '../stock/stock.service';
import { SubscriptionService } from '../subscription/subscription.service';
import { BranchesService } from '../branches/branches.service';
import { CurrencyService } from '../currency/currency.service';

/**
 * Maps a computed line onto the `invoice_items` columns. `description` is
 * dropped deliberately: the shared line shape carries it for the document
 * types that store it, and InvoiceItem has no such column.
 */
function toInvoiceItemData(line: ComputedLine) {
  return {
    productId: line.productId,
    name: line.name,
    qty: line.qty,
    price: line.price,
    taxRate: line.taxRate,
    taxAmount: line.taxAmount,
    discountRate: line.discountRate,
    discountAmount: line.discountAmount,
    total: line.total,
    hsnCode: line.hsnCode,

    // The GST heads. These columns existed and nothing wrote to them, so a
    // return generated off this data reported every supply as zero-rated.
    taxableValue: line.taxableValue,
    cgstRate: line.cgstRate,
    cgstAmount: line.cgstAmount,
    sgstRate: line.sgstRate,
    sgstAmount: line.sgstAmount,
    igstRate: line.igstRate,
    igstAmount: line.igstAmount,
    cessRate: line.cessRate,
    cessAmount: line.cessAmount,
    uqc: line.uqc,

    // The lot this line took stock from. Persisted so the movement can name
    // it and so a reprint of the bill still shows which batch was sold.
    warehouseId: line.warehouseId,
    batchNumber: line.batchNumber,
    serialNumber: line.serialNumber,
    expiryDate: line.expiryDate,
  };
}

@Injectable()
export class InvoicesService {
  constructor(
    private prisma: PrismaService,
    private subscriptionService: SubscriptionService,
    private stock: StockService,
    private fiscalYears: FiscalYearService,
    private posting: PostingService,
    private branches: BranchesService,
    private currency: CurrencyService,
  ) {}

  async list(
    tenantId: string,
    customerId?: string,
    status?: any,
    isAdvance?: boolean,
    filters: { search?: string; from?: string; to?: string } = {},
  ) {
    const where: any = {
      tenantId,
      deletedAt: null,
    };

    // Search by invoice number or customer name.
    const search = filters.search?.trim();
    if (search) {
      where.AND = [
        {
          OR: [
            { invoiceNumber: { contains: search, mode: 'insensitive' } },
            { customer: { name: { contains: search, mode: 'insensitive' } } },
          ],
        },
      ];
    }

    if (filters.from || filters.to) {
      where.date = {
        ...(filters.from ? { gte: new Date(`${filters.from}T00:00:00`) } : {}),
        ...(filters.to ? { lte: new Date(`${filters.to}T23:59:59.999`) } : {}),
      };
    }

    if (customerId) {
      where.customerId = customerId;
    }

    if (status) {
      where.status = status;
    }

    if (isAdvance !== undefined) {
      if (isAdvance) {
        where.OR = [
          { isAdvance: true },
          { advanceConverted: true },
          { convertedFromAdvanceNumber: { not: null } },
        ];
      } else {
        where.isAdvance = false;
        where.convertedFromAdvanceNumber = null;
      }
    }

    return this.prisma.invoice.findMany({
      where,
      include: {
        customer: true,
        payments: {
          orderBy: { date: 'asc' },
        },
        items: true,
      },
      orderBy: { date: 'desc' },
    });
  }

  async findOne(tenantId: string, id: string) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { id, tenantId, deletedAt: null },
      include: {
        customer: true,
        items: {
          include: { product: true },
        },
        payments: {
          orderBy: { date: 'asc' },
        },
      },
    });

    if (!invoice) {
      throw new NotFoundException('Invoice not found.');
    }

    return invoice;
  }

  /** Random, unguessable token used in the public bill link (/bill?s=<token>). */
  static newShareToken() {
    return crypto.randomBytes(16).toString('base64url');
  }

  /**
   * Returns the invoice's public share token, creating one on demand for bills
   * that were generated before public bill links existed.
   */
  async ensureShareToken(tenantId: string, id: string) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { id, tenantId, deletedAt: null },
      select: { id: true, shareToken: true },
    });

    if (!invoice) {
      throw new NotFoundException('Invoice not found.');
    }

    if (invoice.shareToken) {
      return { shareToken: invoice.shareToken };
    }

    const updated = await this.prisma.invoice.update({
      where: { id: invoice.id },
      data: { shareToken: InvoicesService.newShareToken() },
      select: { shareToken: true },
    });

    return { shareToken: updated.shareToken };
  }

  /**
   * Unauthenticated lookup for the public bill page. Only returns the fields a
   * customer needs to read their own bill — never tenant plan/billing internals.
   */
  async findByShareToken(shareToken: string) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { shareToken, deletedAt: null, status: { notIn: ['DRAFT', 'VOID'] } },
      select: {
        invoiceNumber: true,
        date: true,
        dueDate: true,
        status: true,
        isAdvance: true,
        discountAmount: true,
        taxAmount: true,
        subTotal: true,
        totalAmount: true,
        amountPaid: true,
        amountDue: true,
        notes: true,
        doctorName: true,
        diagnosis: true,
        customer: {
          select: {
            name: true,
            phone: true,
            address: true,
            gstin: true,
            age: true,
            gender: true,
          },
        },
        items: {
          select: {
            name: true,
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
            upiId: true,
            googleReviewUrl: true,
            businessType: true,
          },
        },
        // The shop that raised it, so the bill prints the address the customer
        // actually walked into rather than head office's. Name and code too:
        // the number already says PUN, and a bill whose number and heading
        // disagree is the kind of thing a customer rings up about.
        branch: {
          select: { name: true, code: true, address: true, phone: true },
        },
        // What the bill was agreed in, so the printed copy can show the
        // customer their own figure next to the rupee one. Both: an Indian
        // export bill is a rupee document for GST and a dollar document for
        // the customer, and showing only one of them makes it wrong for
        // somebody.
        currency: true,
        exchangeRate: true,
        foreignTotal: true,
      },
    });

    if (!invoice) {
      throw new NotFoundException('Bill not found or no longer available.');
    }

    return invoice;
  }

  async create(tenantId: string, data: any, createdById?: string) {
    // 0. Enforce Pro-Level Subscription / 7-Bill Limit Gate
    await this.subscriptionService.assertCanCreateInvoice(tenantId);

    const {
      customerId,
      items,
      date,
      notes,
      discountAmount: directDiscount,
      status,

      irn,
      ackNo,
      ackDate,

      doctorName,
      diagnosis,

      consigneeName,
      consigneeAddress,
      consigneeGstin,
      consigneeState,

      deliveryNote,
      deliveryNoteDate,
      paymentTerms,
      supplierRef,
      otherReferences,
      buyersOrderNo,
      buyersOrderDate,
      despatchDocNo,
      despatchedThrough,
      destination,
      termsOfDelivery,
      vehicleNumber,
    } = data;

    // Verify customer
    const customer = await this.prisma.customer.findFirst({
      where: { id: customerId, tenantId, deletedAt: null },
    });
    if (!customer) {
      throw new NotFoundException('Customer not found.');
    }

    if (!items || items.length === 0) {
      throw new BadRequestException('Invoice items are required.');
    }

    // A bill dated inside a closed period is refused before any write, so the
    // books behind a filed return cannot move underneath it (roadmap F4).
    await this.fiscalYears.assertPeriodOpen(
      tenantId,
      date ? new Date(date) : new Date(),
      'invoice',
    );

    return this.prisma.$transaction(async (tx) => {
      const tenant = await tx.tenant.findUnique({
        where: { id: tenantId },
      });
      if (!tenant) {
        throw new NotFoundException('Tenant profile not found.');
      }

      // 0b2. Which shop raised this bill.
      //
      // Resolved once, here, because three separate things hang off it: the
      // series the number comes from, the godown the goods leave, and the
      // cost centre the entry posts under. A request that names no branch
      // gets the default one, or null for a business with none -- which is
      // every tenant until they add their first.
      const branch = await this.branches.resolve(tenantId, data.branchId, tx);

      // 0b3. The currency this bill is agreed in, and the rate it is recorded
      // at. Resolved before the lines are costed, because the line amounts the
      // caller sends are in that currency and every stored column is in
      // rupees -- so the conversion has to happen before anything is summed,
      // not after.
      const fx = this.currency.resolveDocument(data);

      // 0c. Where the supply went, decided once. CGST+SGST versus IGST
      // follows from it, and so does the GSTR-1 table the sale lands in.
      // The supply type is settled below, once the lines are costed: only the
      // B2C_LARGE threshold needs the invoice value.
      const gst = resolveDocumentGst({
        tenant,
        party: customer,
        placeOfSupply: data.placeOfSupply ?? null,
        isExport: Boolean(data.isExport),
      });

      // The branch's godown stands in for a line that names none, so a sale
      // in Pune does not quietly relieve the Mumbai stock. A line that names
      // one is left alone: the person entering it knows where the goods
      // actually came from, and a branch may well sell from a central godown.
      const lines =
        branch?.warehouseId
          ? items.map((item: any) =>
              item?.warehouseId
                ? item
                : { ...item, warehouseId: branch.warehouseId },
            )
          : items;

      // The lines, in rupees.
      //
      // The caller sends prices in the document's currency -- USD 400 a unit
      // on an export bill -- and every column this writes is in rupees. So the
      // conversion happens HERE, per line rate, before anything is summed.
      //
      // Per line rate and not on the total, deliberately: `taxableValue` on
      // each stored line is what the HSN summary of a GST return sums, and the
      // house invariant is that a stored line's total always equals what the
      // document total was built from. Converting the grand total instead
      // would leave every line in dollars and the total in rupees, which is
      // the exact failure the one-currency-per-column rule exists to prevent.
      //
      // A rupee document passes through untouched: `toBase` is a no-op for
      // INR, but the map is skipped entirely so a domestic bill is not even
      // reallocated.
      const baseLines =
        fx.currency === 'INR'
          ? lines
          : lines.map((item: any) => ({
              ...item,
              price: Number(
                this.currency.toBase(
                  item?.price ?? 0,
                  fx.exchangeRate,
                  fx.currency,
                ),
              ),
            }));

      // 1. Calculations
      // Shared with every other document type, so an invoice, the sales order
      // it came from and a credit note against it all round identically.
      const products = await loadProductMap(tx, tenantId, baseLines);

      // A batch-tracked line saved with no batch number can never be traced
      // to a lot again -- the information existed only while someone was
      // looking at the goods. So this refuses the save rather than warning.
      this.stock.assertTrackingSatisfied(products, baseLines);
      const totals = computeDocumentTotals(
        baseLines,
        (item) => products.get(String(item.productId || '')) || null,
        directDiscount,
        'salesPrice',
        gst.isInterState,
      );

      const documentGst = gst.withTotal(totals.totalAmount);

      const { subTotal, taxAmount, discountAmount, roundOff, totalAmount } =
        totals;

      // The grand total in the document's currency, for the printed bill.
      //
      // Computed from the FOREIGN lines, not by converting `totalAmount` back.
      // Dividing the rupee figure by the rate does not return what the
      // customer agreed -- 1,000.00 at 3 goes to 3,000.00 and comes back as
      // 999.99 -- and the figure on an export invoice has to be the figure in
      // the contract.
      //
      // `subTotal + taxAmount` and not `totalAmount`: the engine rounds the
      // rupee grand total to whole rupees, which is Indian invoicing
      // convention and has no business being applied to a dollar figure. So
      // the round-off exists on the rupee side only, which is correct -- it is
      // a rupee convention -- and the two totals therefore differ by it.
      const foreignTotals =
        fx.currency === 'INR'
          ? null
          : computeDocumentTotals(
              lines,
              (item) => products.get(String(item.productId || '')) || null,
              directDiscount,
              'salesPrice',
              gst.isInterState,
            );
      const foreignTotal = foreignTotals
        ? Number(
            sum(foreignTotals.subTotal, foreignTotals.taxAmount).toFixed(2),
          )
        : null;
      const processedItems = totals.items.map(toInvoiceItemData);

      // Stock leaves on the sale, but it is now recorded as an append-only
      // StockMovement rather than only decremented on the product -- see
      // StockService and roadmap F3. The movement is written after the
      // invoice exists, further down, because every movement names the
      // document that caused it and that needs the invoice's id.
      //
      // The conditions are unchanged: only if inventory tracking is enabled
      // for this business, and `skipStockMovement` is set by the
      // delivery-challan flow, where the goods already left stock when the
      // challan was dispatched, so billing them must not deduct the same
      // quantity a second time.
      const movesStock = Boolean(tenant.trackInventory) && !data.skipStockMovement;

      const initialPaid = min(
        totalAmount,
        atLeastZero(data.amountPaid ?? data.advanceAmount ?? 0),
      );
      const amountPaid = initialPaid;
      const amountDue = atLeastZero(subtract(totalAmount, amountPaid));

      // Determine if advance bill
      const isAdvance = Boolean(
        data.isAdvance ||
        (compare(data.advanceAmount ?? 0, 0) > 0 && compare(amountDue, 0) > 0)
      );

      // 2. Generate the bill number. An advance bill draws from its own
      // series so the two sequences stay independent.
      //
      // This used to be `counter + 1` inline, with no check that the number
      // was free -- and `invoiceNumber` is unique per tenant, so a bill
      // imported or numbered by hand turned the next create into a 500. The
      // shared helper checks, and prefers `number_series` where the tenant has
      // one.
      const { documentNumber: invoiceNumber } = await generateDocumentNumber(
        tx,
        tenantId,
        isAdvance
          ? {
              delegate: tx.invoice,
              numberField: 'invoiceNumber',
              counterField: 'advanceCounter',
              prefix: tenant.advancePrefix || 'ADV',
              currentCounter: tenant.advanceCounter || 0,
              seriesType: 'ADVANCE',
              branchId: branch?.id ?? null,
            }
          : {
              delegate: tx.invoice,
              numberField: 'invoiceNumber',
              counterField: 'invoiceCounter',
              prefix: tenant.invoicePrefix || 'INV',
              currentCounter: tenant.invoiceCounter || 0,
              seriesType: 'INVOICE',
              branchId: branch?.id ?? null,
            },
      );

      // Determine final invoice status
      let finalStatus = status || 'SENT';
      if (finalStatus !== 'DRAFT' && finalStatus !== 'VOID') {
        if (isZero(amountDue) && compare(totalAmount, 0) > 0) {
          finalStatus = 'PAID';
        } else if (compare(amountPaid, 0) > 0) {
          finalStatus = 'PARTIALLY_PAID';
        } else {
          finalStatus = status || 'SENT';
        }
      }

      const isDraft = finalStatus === 'DRAFT';
      const isVoid = finalStatus === 'VOID';

      if (!isDraft && !isVoid) {
        await tx.customer.update({
          where: { id: customerId },
          data: { outstandingBalance: { increment: amountDue } },
        });
      }

      // Calculate dueDate based on tenant configuration
      const invoiceDate = date ? new Date(date) : new Date();
      const dueDate = new Date(invoiceDate);
      dueDate.setDate(dueDate.getDate() + tenant.dueDays);

      // Create invoice
      const invoice = await tx.invoice.create({
        data: {
          tenantId,
          createdById,
          customerId,
          branchId: branch?.id ?? null,
          currency: fx.currency,
          exchangeRate: fx.exchangeRate,
          rateSource: fx.rateSource,
          foreignTotal,
          invoiceNumber,
          date: invoiceDate,
          dueDate,
          status: finalStatus,
          isAdvance,
          advanceConverted: false,
          discountAmount,
          taxAmount,
          subTotal,
          roundOff,
          totalAmount,
          amountPaid,
          amountDue,
          notes,
          shareToken: InvoicesService.newShareToken(),

          irn,
          ackNo,
          ackDate: ackDate ? new Date(ackDate) : null,

          doctorName,
          diagnosis,

          consigneeName,
          consigneeAddress,
          consigneeGstin,
          consigneeState,

          deliveryNote,
          deliveryNoteDate: deliveryNoteDate
            ? new Date(deliveryNoteDate)
            : null,
          paymentTerms,
          supplierRef,
          otherReferences,
          buyersOrderNo,
          buyersOrderDate: buyersOrderDate ? new Date(buyersOrderDate) : null,
          despatchDocNo,
          despatchedThrough,
          destination,
          termsOfDelivery,
          vehicleNumber,

          placeOfSupply: documentGst.placeOfSupply,
          supplyType: documentGst.supplyType,
          isInterState: documentGst.isInterState,
          // The determination, not just its result: a return must file
          // STATES_DIFFER and refuse UNKNOWN, and both leave isInterState false.
          placeOfSupplyBasis: documentGst.basis,
          isExport: documentGst.isExport,
          reverseCharge: Boolean(data.reverseCharge),

          items: {
            create: processedItems,
          },
        },
        include: {
          items: true,
        },
      });

      // The goods leaving, recorded on the stock ledger and attributed to the
      // bill that moved them. Lines come from the created items, so each
      // movement carries the id of the exact invoice line behind it.
      if (movesStock) {
        await this.stock.recordMovements(tx, {
          tenantId,
          lines: invoice.items.map((item) => ({
            productId: item.productId,
            qty: item.qty,
            price: item.price,
            sourceItemId: item.id,
            // The lot, the unit and the location this line took stock from.
            // Until now these were always null on the movement, because no
            // document line could carry them -- the columns existed and
            // nothing wrote to them.
            warehouseId: item.warehouseId,
            batchNumber: item.batchNumber,
            serialNumber: item.serialNumber,
            expiryDate: item.expiryDate,
          })),
          type: 'SALE',
          direction: 'OUT',
          sourceType: 'INVOICE',
          sourceId: invoice.id,
          date: invoiceDate,
          narration: `Sold on ${invoice.invoiceNumber}`,
          createdById,
          trackInventory: true,
          products,
        });
      }

      // The sale, in the books. After the invoice exists, because the entry
      // names the document that caused it; inside this transaction, because a
      // bill that cannot be accounted for must not be saved on its own.
      //
      // A DRAFT or VOID bill posts nothing: a draft is not a sale yet and a
      // void never was.
      if (invoicePosts(finalStatus)) {
        await this.posting.postDocumentSoftly(tx, {
          tenantId,
          doc: salesInvoiceDoc(invoice, branch?.costCentreCode),
          createdById,
          strict: await this.posting.isStrict(tx, tenantId),
        });
      }

      // If advance payment was made at invoice creation, record initial Payment
      if (compare(amountPaid, 0) > 0 && !isDraft && !isVoid) {
        const validMethods = ['CASH', 'BANK_TRANSFER', 'CARD', 'UPI', 'OTHER'];
        const method = validMethods.includes(data.paymentMethod)
          ? data.paymentMethod
          : 'CASH';

        await tx.payment.create({
          data: {
            tenantId,
            customerId,
            invoiceId: invoice.id,
            amount: amountPaid,
            date: invoiceDate,
            method: method,
            referenceNo: data.paymentReference || 'Advance at Billing',
            notes:
              data.paymentNotes ||
              (isZero(amountDue)
                ? 'Full payment received at invoice creation'
                : `Advance payment of ₹${amountPaid} received at invoice creation`),
          },
        });
      }

      return invoice;
    });
  }

  async update(tenantId: string, id: string, data: any) {
    const {
      status,
      notes,
      date,
      items,
      newAdvanceAmount,
      advanceDate,
      advanceMethod,
      advanceReference,
      advanceNotes,
    } = data;

    const oldInvoice = await this.prisma.invoice.findFirst({
      where: { id, tenantId, deletedAt: null },
      include: { items: true, payments: { orderBy: { date: 'asc' } } },
    });

    if (!oldInvoice) {
      throw new NotFoundException('Invoice not found.');
    }

    // Both dates are checked: a bill cannot be edited while it sits in a
    // closed period, and cannot be moved into one either.
    await this.fiscalYears.assertPeriodOpenForEdit(
      tenantId,
      oldInvoice.date,
      date ? new Date(date) : null,
      'invoice',
    );

    return this.prisma.$transaction(async (tx) => {
      let subTotal = oldInvoice.subTotal;
      let taxAmount = oldInvoice.taxAmount;
      let discountAmount = oldInvoice.discountAmount;
      let roundOff = oldInvoice.roundOff;
      let totalAmount = oldInvoice.totalAmount;
      let amountPaid = oldInvoice.amountPaid;
      let finalStatus = oldInvoice.status;

      // 1. If items are being updated:
      if (items && Array.isArray(items) && items.length > 0) {
        // The bill's own inter-state flag, not a re-derivation: the supply
        // happened where it happened, and editing a line does not move it.
        const products = await loadProductMap(tx, tenantId, items);
        const totals = computeDocumentTotals(
          items,
          (item) => products.get(String(item.productId || '')) || null,
          data.discountAmount,
          'salesPrice',
          oldInvoice.isInterState,
        );

        subTotal = money(totals.subTotal);
        taxAmount = money(totals.taxAmount);
        discountAmount = money(totals.discountAmount);
        roundOff = money(totals.roundOff);
        totalAmount = money(totals.totalAmount);

        const processedItems = totals.items.map((line) => ({
          invoiceId: id,
          ...toInvoiceItemData(line),
        }));

        await tx.invoiceItem.deleteMany({ where: { invoiceId: id } });
        await tx.invoiceItem.createMany({ data: processedItems });
      }

      // 2. If new advance installment is being added:
      if (newAdvanceAmount && Number(newAdvanceAmount) > 0) {
        const addedAmount = money(newAdvanceAmount);
        amountPaid = sum(amountPaid, addedAmount);

        const pCount = (oldInvoice.payments?.length || 0) + 1;
        const ordinal =
          pCount === 1
            ? '1st Advance'
            : pCount === 2
            ? '2nd Advance'
            : pCount === 3
            ? '3rd Advance'
            : `${pCount}th Advance`;

        await tx.payment.create({
          data: {
            tenantId,
            customerId: oldInvoice.customerId,
            invoiceId: id,
            amount: addedAmount,
            date: advanceDate ? new Date(advanceDate) : new Date(),
            method: (advanceMethod as any) || 'CASH',
            referenceNo: advanceReference || null,
            notes: advanceNotes || `${ordinal} payment received`,
          },
        });
      }

      const amountDue = atLeastZero(subtract(totalAmount, amountPaid));

      // 3. Status determination
      if (status && status !== oldInvoice.status) {
        finalStatus = status;
      } else {
        if (compare(amountDue, 0) <= 0 && compare(totalAmount, 0) > 0) {
          finalStatus = 'PAID';
        } else if (compare(amountPaid, 0) > 0) {
          finalStatus = 'PARTIALLY_PAID';
        }
      }

      // 4. Update customer outstanding balance for the net difference
      const oldDue = oldInvoice.amountDue;
      const netDueDifference = subtract(amountDue, oldDue);
      if (
        !isZero(netDueDifference) &&
        finalStatus !== 'DRAFT' &&
        finalStatus !== 'VOID'
      ) {
        await tx.customer.update({
          where: { id: oldInvoice.customerId },
          data: { outstandingBalance: { increment: netDueDifference } },
        });
      }

      // 5. Update invoice
      const updatedInvoice = await tx.invoice.update({
        where: { id },
        data: {
          subTotal,
          taxAmount,
          discountAmount,
          roundOff,
          totalAmount,
          amountPaid,
          amountDue,
          status: finalStatus,
          notes: notes !== undefined ? notes : undefined,
          date: date ? new Date(date) : undefined,
        },
        include: {
          items: true,
          payments: { orderBy: { date: 'asc' } },
          customer: true,
        },
      });

      // 5b. The ledger follows the edit.
      //
      // `repostDocument` reverses what was posted before and posts the new
      // figures as the next revision, so the Day Book shows the bill, the
      // correction and the result. Nothing is overwritten -- an edited bill
      // whose entry had been updated in place would silently change a period
      // a tenant may already have reported.
      //
      // A bill that becomes DRAFT or VOID is reversed and not re-posted: the
      // sale has been withdrawn.
      if (invoicePosts(finalStatus)) {
        await this.posting.repostDocument(tx, {
          tenantId,
          doc: salesInvoiceDoc(
            updatedInvoice,
            await this.branches.costCentreFor(
              tenantId,
              updatedInvoice.branchId,
              tx,
            ),
          ),
        });
      } else {
        await this.posting.reverseDocument(tx, {
          tenantId,
          sourceType: 'SALES_INVOICE',
          sourceId: updatedInvoice.id,
          date: updatedInvoice.date,
          narration: `${updatedInvoice.invoiceNumber} is no longer a live sale`,
        });
      }

      // 6. If this was an advance bill and it is now 100% settled, auto-generate Final Tax Bill!
      let convertedInvoice: any = null;
      if (
        compare(amountDue, 0) <= 0 &&
        oldInvoice.isAdvance &&
        !oldInvoice.advanceConverted
      ) {
        convertedInvoice = await this.convertAdvanceInvoiceToFinalBill(
          tx,
          tenantId,
          id,
        );
      }

      if (convertedInvoice) {
        return convertedInvoice;
      }

      return updatedInvoice;
    });
  }

  /**
   * Cancels a bill: it keeps its number (so the sequence stays auditable) but
   * stops counting anywhere, because every sales query already excludes VOID.
   *
   * A bill with money against it is refused. Cancelling it would drop the sale
   * while its payments stayed in the ledger, and the two reports would never
   * agree again — a credit note is the instrument for that case.
   */
  async cancel(tenantId: string, id: string, reason: string) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { id, tenantId, deletedAt: null },
    });

    if (!invoice) {
      throw new NotFoundException('Invoice not found.');
    }

    if (invoice.status === 'VOID') {
      throw new BadRequestException('This bill is already cancelled.');
    }

    // Cancelling a bill removes it from the period's figures, so it is a
    // write into that period and not into today's.
    await this.fiscalYears.assertPeriodOpen(tenantId, invoice.date, 'invoice');

    if (compare(invoice.amountPaid, 0) > 0) {
      throw new BadRequestException(
        'This bill already has a payment against it. Raise a credit note instead of cancelling it.',
      );
    }

    if (invoice.advanceConverted) {
      throw new BadRequestException(
        'This advance bill has already been converted into a final invoice. Cancel that invoice instead.',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      // A DRAFT never reached the customer's balance, so there is nothing to undo.
      if (invoice.status !== 'DRAFT' && !isZero(invoice.amountDue)) {
        await tx.customer.update({
          where: { id: invoice.customerId },
          data: { outstandingBalance: { decrement: invoice.amountDue } },
        });
      }

      // The sale comes out of the books by reversal, never by deletion, so
      // the cancelled bill and its reversal both stay visible in the Day Book.
      // Dated to the bill's own date, which the period lock above has already
      // confirmed is open.
      await this.posting.reverseDocument(tx, {
        tenantId,
        sourceType: 'SALES_INVOICE',
        sourceId: invoice.id,
        date: invoice.date,
        narration: `${invoice.invoiceNumber} cancelled: ${reason.trim()}`,
      });

      return tx.invoice.update({
        where: { id },
        data: {
          status: 'VOID',
          amountDue: 0,
          cancelReason: reason.trim(),
          cancelledAt: new Date(),
        },
      });
    });
  }

  async remove(tenantId: string, id: string) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { id, tenantId, deletedAt: null },
    });

    if (!invoice) {
      throw new NotFoundException('Invoice not found.');
    }

    return this.prisma.$transaction(async (tx) => {
      // Revert customer outstanding balance if deleted invoice was active
      const wasActive = invoice.status !== 'DRAFT' && invoice.status !== 'VOID';
      if (wasActive) {
        await tx.customer.update({
          where: { id: invoice.customerId },
          data: { outstandingBalance: { decrement: invoice.amountDue } },
        });
      }

      // A soft-deleted bill is out of every figure the tenant sees, so it has
      // to be out of the ledger too -- otherwise a Trial Balance would carry a
      // sale that no report can show.
      await this.posting.reverseDocument(tx, {
        tenantId,
        sourceType: 'SALES_INVOICE',
        sourceId: invoice.id,
        date: invoice.date,
        narration: `${invoice.invoiceNumber} deleted`,
      });

      return tx.invoice.update({
        where: { id },
        data: { deletedAt: new Date() },
      });
    });
  }

  /**
   * Restores a soft-deleted invoice. If its number has since been taken by
   * another invoice, it is given the next number in the tenant's sequence.
   */
  async restore(tenantId: string, id: string) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { id, tenantId, deletedAt: { not: null } },
    });

    if (!invoice) {
      throw new NotFoundException('Deleted invoice not found.');
    }

    return this.prisma.$transaction(async (tx) => {
      let invoiceNumber = invoice.invoiceNumber;
      const clash = await tx.invoice.findFirst({
        where: { tenantId, invoiceNumber, id: { not: id } },
      });

      if (clash) {
        const tenant = await tx.tenant.findUnique({ where: { id: tenantId } });
        if (!tenant) throw new NotFoundException('Business profile not found.');

        const isAdvanceSeries =
          invoice.isAdvance && !invoice.advanceConverted;

        const renumbered = await generateDocumentNumber(
          tx,
          tenantId,
          isAdvanceSeries
            ? {
                delegate: tx.invoice,
                numberField: 'invoiceNumber',
                counterField: 'advanceCounter',
                prefix: tenant.advancePrefix || 'ADV',
                currentCounter: tenant.advanceCounter || 0,
                seriesType: 'ADVANCE',
                branchId: invoice.branchId,
              }
            : {
                delegate: tx.invoice,
                numberField: 'invoiceNumber',
                counterField: 'invoiceCounter',
                prefix: tenant.invoicePrefix || 'INV',
                currentCounter: tenant.invoiceCounter || 0,
                seriesType: 'INVOICE',
                branchId: invoice.branchId,
              },
        );

        invoiceNumber = renumbered.documentNumber;
      }

      // Re-apply what remove() reverted
      const isActive = invoice.status !== 'DRAFT' && invoice.status !== 'VOID';
      if (isActive && !isZero(invoice.amountDue)) {
        await tx.customer.update({
          where: { id: invoice.customerId },
          data: { outstandingBalance: { increment: invoice.amountDue } },
        });
      }

      const restored = await tx.invoice.update({
        where: { id },
        data: { deletedAt: null, invoiceNumber },
      });

      return {
        ...restored,
        renumbered: invoiceNumber !== invoice.invoiceNumber,
        previousInvoiceNumber: invoice.invoiceNumber,
      };
    });
  }

  /**
   * Automatically generates a new regular final Tax Invoice when an Advance Bill is fully settled.
   * This ensures users don't have to audit provisional advance bill numbers.
   */
  async convertAdvanceInvoiceToFinalBill(
    tx: any,
    tenantId: string,
    advanceInvoiceId: string,
  ) {
    const advanceInvoice = await tx.invoice.findFirst({
      where: { id: advanceInvoiceId, tenantId, deletedAt: null },
      include: {
        items: true,
        customer: true,
        payments: { orderBy: { date: 'asc' } },
      },
    });

    if (!advanceInvoice || !advanceInvoice.isAdvance || advanceInvoice.advanceConverted) {
      return null;
    }

    // 1. Fetch tenant profile to get regular invoice prefix & next counter
    const tenant = await tx.tenant.findUnique({
      where: { id: tenantId },
    });
    if (!tenant) return null;

    // The advance bill is renumbered into the regular series. Through the
    // shared helper, so the number is checked free and comes from
    // `number_series` where the tenant has one.
    const { documentNumber: finalInvoiceNumber } = await generateDocumentNumber(
      tx,
      tenantId,
      {
        delegate: tx.invoice,
        numberField: 'invoiceNumber',
        counterField: 'invoiceCounter',
        prefix: tenant.invoicePrefix || 'INV',
        currentCounter: tenant.invoiceCounter || 0,
        seriesType: 'INVOICE',
        // The branch the advance was raised at. A settled MUM advance becomes
        // a MUM tax invoice, not a head-office one.
        branchId: advanceInvoice.branchId,
      },
    );

    const previousAdvanceNumber = advanceInvoice.invoiceNumber;
    const finalNotes = advanceInvoice.notes
      ? `${advanceInvoice.notes} | Converted from Advance Bill #${previousAdvanceNumber}`
      : `Converted from Advance Bill #${previousAdvanceNumber}`;

    // 2. In-place upgrade of the advance bill into the regular Tax Invoice:
    // - Converts the bill number to the next regular sequential invoice number (e.g. INV-00064)
    // - Sets isAdvance to false so it is now a standard regular bill
    // - Keeps all payment history intact on this bill so everyone can see each advance installment
    // - Sets amountDue to 0 and status to PAID
    const updatedFinalInvoice = await tx.invoice.update({
      where: { id: advanceInvoice.id },
      data: {
        invoiceNumber: finalInvoiceNumber,
        isAdvance: false,
        advanceConverted: true,
        convertedFromAdvanceNumber: previousAdvanceNumber,
        status: 'PAID',
        amountPaid: advanceInvoice.totalAmount,
        amountDue: 0,
        notes: finalNotes,
      },
      include: {
        items: true,
        customer: true,
        payments: { orderBy: { date: 'asc' } },
      },
    });

    return updatedFinalInvoice;
  }
}
