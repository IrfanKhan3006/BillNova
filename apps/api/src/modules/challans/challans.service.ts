import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { FiscalYearService } from '../fiscal-years/fiscal-year.service';
import { InvoicesService } from '../invoices/invoices.service';
import {
  generateDocumentNumber,
  computeDocumentTotals,
  ensureShareToken,
  loadProductMap,
  resolveDocumentGst,
} from '../../common/utils/document-number.util';
import { StockService } from '../stock/stock.service';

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
 * Delivery challans: goods leaving the premises before, or without, a bill —
 * a delivery against an order, material out for job work, a sample, or
 * returnable packaging.
 *
 * Stock leaves when the challan is dispatched, because that is when the goods
 * physically go. The invoice raised from a challan therefore must not deduct
 * the same quantity again, which is what the `skipStockMovement` flag passed
 * into InvoicesService is for.
 */
@Injectable()
export class ChallansService {
  constructor(
    private prisma: PrismaService,
    private invoicesService: InvoicesService,
    private stock: StockService,
    private fiscalYears: FiscalYearService,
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
        { challanNumber: { contains: q, mode: 'insensitive' } },
        { vehicleNumber: { contains: q, mode: 'insensitive' } },
        { customer: { name: { contains: q, mode: 'insensitive' } } },
      ];
    }

    return this.prisma.deliveryChallan.findMany({
      where,
      include: {
        customer: true,
        items: true,
        salesOrder: { select: { id: true, salesOrderNumber: true } },
      },
      orderBy: { date: 'desc' },
    });
  }

  async findOne(tenantId: string, id: string) {
    const challan = await this.prisma.deliveryChallan.findFirst({
      where: { id, tenantId, deletedAt: null },
      include: {
        customer: true,
        items: { include: { product: true } },
        salesOrder: {
          select: { id: true, salesOrderNumber: true, date: true },
        },
        invoice: {
          select: {
            id: true,
            invoiceNumber: true,
            status: true,
            totalAmount: true,
            amountDue: true,
            date: true,
          },
        },
        tenant: { select: TENANT_HEADER },
      },
    });

    if (!challan) {
      throw new NotFoundException('Delivery challan not found.');
    }

    return challan;
  }

  async create(tenantId: string, data: any, createdById?: string) {
    const { customerId, items } = data;

    if (!items || items.length === 0) {
      throw new BadRequestException('Delivery challan items are required.');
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
   * Sales Order → Delivery Challan. Carries the ordered lines and the ship-to
   * party forward, so dispatching against an order is one step.
   */
  async createFromSalesOrder(
    tenantId: string,
    salesOrderId: string,
    overrides: any = {},
    createdById?: string,
  ) {
    const order = await this.prisma.salesOrder.findFirst({
      where: { id: salesOrderId, tenantId, deletedAt: null },
      include: { items: true },
    });

    if (!order) {
      throw new NotFoundException('Sales order not found.');
    }
    if (order.status === 'CANCELLED') {
      throw new BadRequestException(
        'A cancelled sales order cannot be dispatched.',
      );
    }
    if (order.items.length === 0) {
      throw new BadRequestException(
        'This sales order has no items to dispatch.',
      );
    }

    const items =
      Array.isArray(overrides.items) && overrides.items.length > 0
        ? overrides.items
        : order.items.map((item) => ({
            productId: item.productId,
            name: item.name,
            description: item.description,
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
          customerId: order.customerId,
          salesOrderId: order.id,
          date: overrides.date,
          status: overrides.status,
          challanType: overrides.challanType,
          termsOfDelivery: overrides.termsOfDelivery ?? order.deliveryTerms,
          vehicleNumber: overrides.vehicleNumber,
          despatchedThrough: overrides.despatchedThrough,
          destination: overrides.destination,
          notes: overrides.notes ?? order.notes,
          shipToName: overrides.shipToName ?? order.shipToName,
          shipToAddress: overrides.shipToAddress ?? order.shipToAddress,
          shipToGstin: overrides.shipToGstin ?? order.shipToGstin,
          shipToState: overrides.shipToState ?? order.shipToState,
          items,
        },
        createdById,
      ),
    );
  }

  /**
   * Mark the goods as gone. This is the point stock moves, so it is guarded by
   * `stockApplied` and cannot be run twice.
   */
  async dispatch(tenantId: string, id: string, status = 'DISPATCHED') {
    const challan = await this.prisma.deliveryChallan.findFirst({
      where: { id, tenantId, deletedAt: null },
      include: { items: true },
    });

    if (!challan) {
      throw new NotFoundException('Delivery challan not found.');
    }
    if (challan.status === 'CANCELLED') {
      throw new BadRequestException(
        'A cancelled delivery challan cannot be dispatched.',
      );
    }
    if (challan.status === 'INVOICED') {
      throw new BadRequestException(
        'This delivery challan has already been billed.',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      if (!challan.stockApplied) {
        const tenant = await tx.tenant.findUnique({ where: { id: tenantId } });
        await this.moveStock(tx, tenantId, challan.items, tenant, 'out', challan);
      }

      return tx.deliveryChallan.update({
        where: { id: challan.id },
        data: { status: status as any, stockApplied: true },
        include: { items: true, customer: true },
      });
    });
  }

  /**
   * Delivery Challan → Invoice. Delegates to InvoicesService so the bill is
   * created by exactly the same code path as a manually raised one — the plan
   * limit and the customer's outstanding balance behave identically.
   *
   * Stock is the one exception: if the goods already left on dispatch, the
   * bill must not deduct them a second time.
   */
  async convertToInvoice(
    tenantId: string,
    id: string,
    overrides: any = {},
    createdById?: string,
  ) {
    const challan = await this.prisma.deliveryChallan.findFirst({
      where: { id, tenantId, deletedAt: null },
      include: { items: true },
    });

    if (!challan) {
      throw new NotFoundException('Delivery challan not found.');
    }
    if (challan.convertedInvoiceId) {
      throw new BadRequestException(
        'This delivery challan has already been billed.',
      );
    }
    if (challan.status === 'CANCELLED') {
      throw new BadRequestException(
        'A cancelled delivery challan cannot be billed.',
      );
    }
    if (challan.items.length === 0) {
      throw new BadRequestException(
        'This delivery challan has no items to bill.',
      );
    }

    const invoice = await this.invoicesService.create(
      tenantId,
      {
        customerId: challan.customerId,
        date: overrides.date,
        notes: overrides.notes ?? challan.notes,
        status: overrides.status,
        // The goods left stock when the challan was dispatched.
        skipStockMovement: challan.stockApplied,
        // Carry the challan reference onto the bill using the dispatch fields
        // the invoice print template already renders.
        deliveryNote: challan.challanNumber,
        deliveryNoteDate: challan.date,
        despatchDocNo: challan.challanNumber,
        despatchedThrough: challan.despatchedThrough,
        destination: challan.destination,
        vehicleNumber: challan.vehicleNumber,
        termsOfDelivery: challan.termsOfDelivery,
        consigneeName: challan.shipToName,
        consigneeAddress: challan.shipToAddress,
        consigneeGstin: challan.shipToGstin,
        consigneeState: challan.shipToState,
        items: challan.items.map((item) => ({
          productId: item.productId,
          name: item.name,
          qty: item.qty,
          price: item.price,
          taxRate: item.taxRate,
          discountRate: item.discountRate,
          hsnCode: item.hsnCode,
        })),
      },
      createdById,
    );

    // Only once the invoice exists do we close the challan out. If invoice
    // creation threw (plan limit, validation) the challan is left untouched.
    await this.prisma.deliveryChallan.update({
      where: { id: challan.id },
      data: { status: 'INVOICED', convertedInvoiceId: invoice.id },
    });

    return invoice;
  }

  /**
   * Cancel the challan. If the goods had already left stock they come back,
   * because a cancelled challan means nothing was dispatched after all.
   */
  async cancel(tenantId: string, id: string) {
    const challan = await this.prisma.deliveryChallan.findFirst({
      where: { id, tenantId, deletedAt: null },
      include: { items: true },
    });

    if (!challan) {
      throw new NotFoundException('Delivery challan not found.');
    }
    if (challan.status === 'CANCELLED') {
      throw new BadRequestException(
        'This delivery challan is already cancelled.',
      );
    }

    // Cancelling returns the goods to stock, which is a write into the
    // challan's own period.
    await this.fiscalYears.assertPeriodOpen(
      tenantId,
      challan.date,
      'delivery challan',
    );
    if (challan.convertedInvoiceId) {
      throw new BadRequestException(
        'This delivery challan has been billed and can no longer be cancelled.',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      if (challan.stockApplied) {
        const tenant = await tx.tenant.findUnique({ where: { id: tenantId } });
        await this.moveStock(tx, tenantId, challan.items, tenant, 'in', challan);
      }

      return tx.deliveryChallan.update({
        where: { id: challan.id },
        data: { status: 'CANCELLED', stockApplied: false },
        include: { items: true, customer: true },
      });
    });
  }

  async update(tenantId: string, id: string, data: any) {
    const existing = await this.prisma.deliveryChallan.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
    if (!existing) {
      throw new NotFoundException('Delivery challan not found.');
    }
    if (existing.convertedInvoiceId) {
      throw new BadRequestException(
        'This delivery challan has already been billed and can no longer be edited.',
      );
    }

    // Both ends of the move have to be in an open period.
    await this.fiscalYears.assertPeriodOpenForEdit(
      tenantId,
      existing.date,
      data.date !== undefined ? new Date(data.date) : null,
      'delivery challan',
    );

    return this.prisma.$transaction(async (tx) => {
      const scalarUpdate: any = {};

      if (data.status !== undefined) scalarUpdate.status = data.status;
      if (data.date !== undefined) scalarUpdate.date = new Date(data.date);
      if (data.challanType !== undefined) {
        scalarUpdate.challanType = data.challanType;
      }
      for (const field of [
        'vehicleNumber',
        'despatchedThrough',
        'destination',
        'termsOfDelivery',
        'notes',
        'shipToName',
        'shipToAddress',
        'shipToGstin',
        'shipToState',
      ]) {
        if (data[field] !== undefined) {
          scalarUpdate[field] = data[field]?.trim() || null;
        }
      }

      // Editing the lines of a challan whose goods have already left would
      // leave the stock movement out of step with what it recorded.
      if (Array.isArray(data.items) && data.items.length > 0) {
        if (existing.stockApplied) {
          throw new BadRequestException(
            'The items on a dispatched challan cannot be changed. Cancel it and raise a new one instead.',
          );
        }

        const products = await this.loadProducts(tx, tenantId, data.items);
        // Reused, not re-derived -- see the note in the create path.
        const totals = computeDocumentTotals(
          data.items,
          (item) => products.get(String(item.productId || '')) || null,
          data.discountAmount,
          'salesPrice',
          existing.isInterState,
        );

        await tx.deliveryChallanItem.deleteMany({ where: { challanId: id } });

        scalarUpdate.subTotal = totals.subTotal;
        scalarUpdate.taxAmount = totals.taxAmount;
        scalarUpdate.discountAmount = totals.discountAmount;
        scalarUpdate.roundOff = totals.roundOff;
        scalarUpdate.totalAmount = totals.totalAmount;
        scalarUpdate.items = { create: totals.items };
      }

      return tx.deliveryChallan.update({
        where: { id },
        data: scalarUpdate,
        include: { items: true, customer: true },
      });
    });
  }

  async remove(tenantId: string, id: string) {
    const existing = await this.prisma.deliveryChallan.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
    if (!existing) {
      throw new NotFoundException('Delivery challan not found.');
    }
    if (existing.convertedInvoiceId) {
      throw new BadRequestException(
        'This delivery challan has already been billed and cannot be deleted.',
      );
    }
    if (existing.stockApplied) {
      throw new BadRequestException(
        'This delivery challan has moved stock. Cancel it instead, so the stock is returned.',
      );
    }

    await this.prisma.deliveryChallan.update({
      where: { id },
      data: { deletedAt: new Date() },
    });

    return { message: 'Delivery challan deleted.' };
  }

  /** Public share token for the WhatsApp link, created on first share. */
  async ensureShareToken(tenantId: string, id: string) {
    return ensureShareToken(
      this.prisma.deliveryChallan,
      tenantId,
      id,
      'Delivery challan not found.',
    );
  }

  /** Unauthenticated lookup for the public delivery challan page. */
  async findByShareToken(shareToken: string) {
    const challan = await this.prisma.deliveryChallan.findFirst({
      where: { shareToken, deletedAt: null },
      select: {
        challanNumber: true,
        date: true,
        status: true,
        challanType: true,
        subTotal: true,
        taxAmount: true,
        discountAmount: true,
        totalAmount: true,
        vehicleNumber: true,
        despatchedThrough: true,
        destination: true,
        termsOfDelivery: true,
        shipToName: true,
        shipToAddress: true,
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

    if (!challan) {
      throw new NotFoundException(
        'Delivery challan not found or no longer available.',
      );
    }

    return { kind: 'DELIVERY_CHALLAN' as const, ...challan };
  }

  private async createWithin(
    tx: any,
    tenantId: string,
    data: any,
    createdById?: string,
  ) {
    // Refuse a document dated into a closed period before anything is
    // numbered or written.
    await this.fiscalYears.assertPeriodOpen(
      tenantId,
      data.date ? new Date(data.date) : new Date(),
      'delivery challan',
    );

    const tenant = await tx.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) {
      throw new NotFoundException('Tenant profile not found.');
    }

    const { documentNumber } = await generateDocumentNumber(tx, tenantId, {
      delegate: tx.deliveryChallan,
      numberField: 'challanNumber',
      counterField: 'challanCounter',
      prefix: tenant.challanPrefix || 'DC',
      currentCounter: tenant.challanCounter || 0,
      seriesType: 'CHALLAN',
    });

    // A challan is not itself a GST supply document, but it converts into the
    // invoice that is, and the challan is what the customer signs for. If the
    // two split the tax differently the figure on the paper the driver carried
    // does not match the bill, which is the same class of mismatch section 2.1
    // found between a sales order and its invoice.
    const customer = await tx.customer.findFirst({
      where: { id: data.customerId, tenantId, deletedAt: null },
      select: { id: true, gstin: true, stateCode: true },
    });
    if (!customer) {
      throw new NotFoundException('Customer not found.');
    }

    const gst = resolveDocumentGst({
      tenant,
      party: customer,
      placeOfSupply: data.placeOfSupply ?? data.shipToState ?? null,
      isExport: Boolean(data.isExport),
    });

    const products = await this.loadProducts(tx, tenantId, data.items);
    const totals = computeDocumentTotals(
      data.items,
      (item) => products.get(String(item.productId || '')) || null,
      data.discountAmount,
      'salesPrice',
      gst.isInterState,
    );

    const documentGst = gst.withTotal(totals.totalAmount);

    // A challan created straight as dispatched moves stock there and then,
    // which is the common case: the paperwork is written as the vehicle leaves.
    const dispatchedOnCreate =
      data.status === 'DISPATCHED' || data.status === 'DELIVERED';

    const created = await tx.deliveryChallan.create({
      data: {
        tenantId,
        customerId: data.customerId,
        salesOrderId: data.salesOrderId || null,
        createdById,
        challanNumber: documentNumber,
        date: data.date ? new Date(data.date) : new Date(),
        status: data.status || 'DRAFT',
        challanType: data.challanType || 'DELIVERY',
        stockApplied: dispatchedOnCreate,
        subTotal: totals.subTotal,
        taxAmount: totals.taxAmount,
        discountAmount: totals.discountAmount,
        // `computeDocumentTotals` already rounds to the rupee and hands back
        // the difference as `roundOff`; the extra `Math.round` here rounded an
        // already-rounded figure and discarded the record of it.
        roundOff: totals.roundOff,
        totalAmount: totals.totalAmount,

        placeOfSupply: documentGst.placeOfSupply,
        supplyType: documentGst.supplyType,
        isInterState: documentGst.isInterState,
          // The determination, not just its result: a return must file
          // STATES_DIFFER and refuse UNKNOWN, and both leave isInterState false.
          placeOfSupplyBasis: documentGst.basis,
        isExport: documentGst.isExport,
        reverseCharge: Boolean(data.reverseCharge),

        vehicleNumber: data.vehicleNumber?.trim() || null,
        despatchedThrough: data.despatchedThrough?.trim() || null,
        destination: data.destination?.trim() || null,
        termsOfDelivery: data.termsOfDelivery?.trim() || null,
        notes: data.notes?.trim() || null,
        shipToName: data.shipToName?.trim() || null,
        shipToAddress: data.shipToAddress?.trim() || null,
        shipToGstin: data.shipToGstin?.trim() || null,
        shipToState: data.shipToState?.trim() || null,
        items: { create: totals.items },
      },
      include: { items: true, customer: true },
    });

    // After the create, not before: every movement names the document that
    // caused it, and that needs the challan's id. Lines come from the created
    // items, so each movement carries the id of the exact line behind it.
    if (dispatchedOnCreate) {
      await this.moveStock(tx, tenantId, created.items, tenant, 'out', created);
    }

    return created;
  }

  /**
   * Stock movement for the challan's lines. 'out' when the goods leave,
   * 'in' to reverse that. Services and tenants that do not track inventory
   * are skipped, as everywhere else.
   */
  private async moveStock(
    tx: any,
    tenantId: string,
    items: any[],
    tenant: any,
    direction: 'in' | 'out',
    challan?: { id?: string | null; challanNumber?: string | null; date?: Date | null },
  ) {
    if (!tenant?.trackInventory) return;

    // Goods leaving on a challan are a DELIVERY; bringing them back is a
    // REVERSAL, so the ledger says why stock moved and not merely which way.
    const products = await loadProductMap(tx, tenantId, items);

    await this.stock.recordMovements(tx, {
      tenantId,
      lines: items.map((item) => ({
        productId: item.productId,
        qty: item.qty,
        price: item.price,
        sourceItemId: item.id ?? null,
        warehouseId: item.warehouseId ?? null,
        batchNumber: item.batchNumber ?? null,
        serialNumber: item.serialNumber ?? null,
        expiryDate: item.expiryDate ?? null,
      })),
      type: direction === 'out' ? 'DELIVERY' : 'REVERSAL',
      direction: direction === 'out' ? 'OUT' : 'IN',
      sourceType: 'DELIVERY_CHALLAN',
      sourceId: String(challan?.id ?? ''),
      date: challan?.date ?? null,
      narration:
        direction === 'out'
          ? `Despatched on ${challan?.challanNumber ?? 'challan'}`
          : `Returned to stock, ${challan?.challanNumber ?? 'challan'} cancelled`,
      trackInventory: true,
      products,
    });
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
