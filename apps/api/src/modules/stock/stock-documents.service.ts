import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { generateDocumentNumber } from '../../common/utils/document-number.util';
import { PrismaService } from '../../database/prisma.service';
import { StockService } from './stock.service';

/** The three shapes, and the prefix each numbers from. */
const KINDS = {
  TRANSFER: { prefix: 'TRN', label: 'transfer' },
  ADJUSTMENT: { prefix: 'ADJ', label: 'adjustment' },
  JOURNAL: { prefix: 'STJ', label: 'stock journal' },
} as const;

type Kind = keyof typeof KINDS;

/**
 * Transfers, adjustments and stock journals (roadmap Phase 3).
 *
 * WHAT EACH ONE DOES TO THE LEDGER
 *
 *   TRANSFER   -- two movements per line, TRANSFER_OUT and TRANSFER_IN, same
 *                 source, netting to zero. The business holds exactly as much
 *                 as before; only the location changed. This is why a
 *                 transfer must never alter total on-hand, and a test asserts
 *                 it.
 *   ADJUSTMENT -- one movement per line, signed, for the difference between
 *                 what was counted and what the ledger says.
 *   JOURNAL    -- one movement per line, in the direction given: consumption,
 *                 production, scrap, samples.
 *
 * WHY NONE OF THESE POST TO THE MONEY LEDGER
 *
 * An adjustment that writes off 50,000 of stock is a real loss and belongs in
 * the P&L. A stock journal turning raw material into finished goods moves
 * value between two asset heads. Both need the inventory-to-Balance-Sheet
 * link, which is roadmap R9 (closing stock) and is not built, and both would
 * post against a chart of accounts no accountant has reviewed (R6).
 *
 * Posting them now would put a *wrong* number in the P&L, which is worse than
 * no number, because a wrong number is believed. So the stock ledger is
 * complete and correct from today, `postedAt` stays null, and the pass that
 * closes R9 can find exactly what it has yet to post.
 */
@Injectable()
export class StockDocumentsService {
  constructor(
    private prisma: PrismaService,
    private stock: StockService,
  ) {}

  async list(
    tenantId: string,
    filters: { type?: string; from?: string; to?: string } = {},
  ) {
    const docs = await this.prisma.stockDocument.findMany({
      where: {
        tenantId,
        deletedAt: null,
        ...(filters.type ? { type: filters.type } : {}),
        ...(filters.from || filters.to
          ? {
              date: {
                ...(filters.from ? { gte: new Date(filters.from) } : {}),
                ...(filters.to ? { lte: new Date(filters.to) } : {}),
              },
            }
          : {}),
      },
      orderBy: { date: 'desc' },
      include: {
        fromWarehouse: { select: { id: true, name: true } },
        toWarehouse: { select: { id: true, name: true } },
        items: { include: { product: { select: { id: true, name: true, unit: true } } } },
      },
    });

    return docs.map((d) => ({
      ...d,
      items: d.items.map((i) => ({
        ...i,
        quantity: Number(i.quantity),
        rate: Number(i.rate),
      })),
      /**
       * Said on every row, because a user looking at a 50,000 write-off will
       * reasonably assume the P&L knows about it.
       */
      affectsLedger: false,
    }));
  }

  async get(tenantId: string, id: string) {
    const doc = await this.prisma.stockDocument.findFirst({
      where: { id, tenantId, deletedAt: null },
      include: {
        fromWarehouse: true,
        toWarehouse: true,
        items: { include: { product: true } },
        },
    });
    if (!doc) throw new NotFoundException('That document does not exist.');
    return doc;
  }

  /**
   * Record one.
   *
   * The lines are validated against each product's tracking policy before
   * anything is written, the same gate a sales invoice goes through: a
   * batch-tracked product adjusted without a batch number produces a movement
   * that can never be tied to a lot.
   */
  async create(tenantId: string, kind: Kind, dto: any, userId?: string | null) {
    const spec = KINDS[kind];
    if (!spec) throw new BadRequestException('Unknown stock document type.');

    const items: any[] = Array.isArray(dto?.items) ? dto.items : [];
    if (items.length === 0) {
      throw new BadRequestException(`A ${spec.label} needs at least one line.`);
    }

    const date = dto?.date ? new Date(dto.date) : new Date();
    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException('That date cannot be read.');
    }

    // A transfer needs both ends, and they must differ -- a transfer to the
    // same place is two movements that cancel, i.e. nothing, and recording
    // nothing as though it were something is worse than refusing.
    if (kind === 'TRANSFER') {
      if (!dto?.fromWarehouseId || !dto?.toWarehouseId) {
        throw new BadRequestException(
          'A transfer needs the warehouse it leaves and the one it arrives in.',
        );
      }
      if (dto.fromWarehouseId === dto.toWarehouseId) {
        throw new BadRequestException(
          'That transfer starts and ends in the same warehouse, so nothing would move.',
        );
      }
      await this.assertWarehouses(tenantId, [
        dto.fromWarehouseId,
        dto.toWarehouseId,
      ]);
    }

    // An adjustment with no reason is indistinguishable from theft, so it is
    // required here and only here.
    if (kind === 'ADJUSTMENT' && !String(dto?.reason ?? '').trim()) {
      throw new BadRequestException(
        'An adjustment needs a reason. A stock correction with none cannot be ' +
          'told apart from a loss nobody owned up to.',
      );
    }

    const direction: 'IN' | 'OUT' = dto?.direction === 'IN' ? 'IN' : 'OUT';

    return this.prisma.$transaction(async (tx) => {
      const products = await this.loadProducts(tx, tenantId, items);

      // The same gate a bill goes through.
      this.stock.assertTrackingSatisfied(
        products,
        items.map((i) => ({
          productId: i.productId,
          qty: i.quantity,
          batchNumber: i.batchNumber,
          serialNumber: i.serialNumber,
          expiryDate: i.expiryDate ? new Date(i.expiryDate) : null,
        })),
      );

      const tenant = await tx.tenant.findUnique({
        where: { id: tenantId },
        select: { trackInventory: true },
      });
      if (!tenant?.trackInventory) {
        throw new BadRequestException(
          'Inventory tracking is switched off for this business, so stock ' +
            'documents would have nothing to move.',
        );
      }

      const { documentNumber } = await generateDocumentNumber(tx, tenantId, {
        delegate: tx.stockDocument,
        numberField: 'number',
        // No tenant counter column for these, and `counterField` is
        // omitted rather than pointed at a harmless-looking column: the
        // helper writes the counter into whatever it is given, so `id` would
        // have tried to set the tenant's primary key to 1.
        prefix: spec.prefix,
        currentCounter: await tx.stockDocument.count({
          where: { tenantId, type: kind },
        }),
      });

      const doc = await tx.stockDocument.create({
        data: {
          tenantId,
          type: kind,
          number: documentNumber,
          date,
          fromWarehouseId: dto?.fromWarehouseId || null,
          toWarehouseId: dto?.toWarehouseId || null,
          reason: String(dto?.reason ?? '').trim() || null,
          narration: String(dto?.narration ?? '').trim() || null,
          createdById: userId ?? null,
          items: {
            create: items.map((i) => ({
              productId: i.productId,
              quantity: Math.abs(Number(i.quantity)),
              rate: Number(i.rate ?? 0),
              batchNumber: i.batchNumber?.trim() || null,
              serialNumber: i.serialNumber?.trim() || null,
              expiryDate: i.expiryDate ? new Date(i.expiryDate) : null,
              narration: i.narration?.trim() || null,
            })),
          },
        },
        include: { items: true },
      });

      const lines = doc.items.map((i) => ({
        productId: i.productId,
        qty: i.quantity,
        price: i.rate,
        sourceItemId: i.id,
        batchNumber: i.batchNumber,
        serialNumber: i.serialNumber,
        expiryDate: i.expiryDate,
      }));

      if (kind === 'TRANSFER') {
        // WHY A TRANSFER IGNORES THE RATE ON ITS OWN LINES
        //
        // The first version used `item.rate` for both legs, and dev caught it
        // at once: moving 30 units between two of our own godowns changed the
        // total stock value by 300, because the rate someone typed was not
        // what the stock had cost. A transfer that revalues stock is the
        // inventory misstatement this system goes to some length to avoid
        // everywhere else -- and it would do it silently, on an operation a
        // user thinks of as moving a box across a yard.
        //
        // So the cost comes from the lots actually being moved. Each leg is
        // written per allocation, at that lot's own cost, which makes the two
        // legs value-identical by construction rather than by arithmetic that
        // has to be got right. It also carries the batch across, which is
        // what a transfer of batch-tracked stock has to do.
        const legs = await this.allocateTransfer(
          tx,
          tenantId,
          doc,
          lines,
          date,
        );

        await this.stock.recordMovements(tx, {
          tenantId,
          lines: legs.map((l) => ({ ...l, warehouseId: doc.fromWarehouseId })),
          type: 'TRANSFER_OUT',
          direction: 'OUT',
          sourceType: 'STOCK_TRANSFER',
          sourceId: doc.id,
          date,
          narration: `Transferred out on ${doc.number}`,
          trackInventory: true,
          products,
          createdById: userId ?? null,
        });

        await this.stock.recordMovements(tx, {
          tenantId,
          lines: legs.map((l) => ({ ...l, warehouseId: doc.toWarehouseId })),
          type: 'TRANSFER_IN',
          direction: 'IN',
          sourceType: 'STOCK_TRANSFER',
          sourceId: doc.id,
          date,
          narration: `Transferred in on ${doc.number}`,
          trackInventory: true,
          products,
          createdById: userId ?? null,
        });
      } else {
        await this.stock.recordMovements(tx, {
          tenantId,
          lines: lines.map((l) => ({
            ...l,
            warehouseId:
              (direction === 'IN' ? doc.toWarehouseId : doc.fromWarehouseId) ??
              null,
          })),
          type: kind === 'ADJUSTMENT' ? 'ADJUSTMENT' : 'STOCK_JOURNAL' as any,
          direction,
          sourceType: kind === 'ADJUSTMENT' ? 'STOCK_ADJUSTMENT' : 'STOCK_JOURNAL',
          sourceId: doc.id,
          date,
          narration: doc.reason
            ? `${doc.number}: ${doc.reason}`
            : `${doc.number}`,
          trackInventory: true,
          products,
          createdById: userId ?? null,
        });
      }

      return {
        ...doc,
        items: doc.items.map((i) => ({
          ...i,
          quantity: Number(i.quantity),
          rate: Number(i.rate),
        })),
        // Deliberately told, not left to be discovered.
        affectsLedger: false,
        ledgerNote:
          kind === 'TRANSFER'
            ? 'A transfer moves stock between your own locations, so the total ' +
              'you hold and its value are unchanged. Nothing is posted to the ' +
              'accounts, and nothing should be.'
            : 'Stock has moved. The money ledger has not been told yet: tying ' +
              'inventory to the Balance Sheet is still outstanding, so this ' +
              'does not yet reach the P&L.',
      };
    });
  }

  /**
   * Undo one, by appending the reverse. Never by deleting: the movements are
   * append-only for the same reason journal entries are, and a transfer that
   * was deleted would leave the two warehouses silently wrong with no record
   * of why.
   */
  async reverse(tenantId: string, id: string) {
    const doc = await this.get(tenantId, id);

    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.stockMovement.findFirst({
        where: { tenantId, sourceId: doc.id, type: 'REVERSAL' },
        select: { id: true },
      });
      if (existing) {
        throw new BadRequestException(
          `${doc.number} has already been reversed.`,
        );
      }

      await this.stock.reverseSource(
        tx,
        tenantId,
        doc.type === 'TRANSFER' ? 'STOCK_TRANSFER' : doc.type === 'ADJUSTMENT' ? 'STOCK_ADJUSTMENT' : 'STOCK_JOURNAL',
        doc.id,
        `Reversal of ${doc.number}`,
      );

      return { reversed: doc.number };
    });
  }

  /**
   * Split each transfer line into the lots it actually comes out of, at those
   * lots' own cost.
   *
   * Refuses a transfer of stock the warehouse does not hold. A sale may
   * legitimately go short -- goods arrive before the paperwork -- but a
   * transfer cannot: you cannot carry a box out of a godown that has no box
   * in it, and letting it through would leave one warehouse permanently
   * negative and the other holding stock that came from nowhere.
   */
  private async allocateTransfer(
    tx: any,
    tenantId: string,
    doc: { number: string; fromWarehouseId: string | null },
    lines: any[],
    date: Date,
  ) {
    const legs: any[] = [];

    for (const line of lines) {
      const result = await this.stock.suggestAllocation(
        tenantId,
        line.productId,
        line.qty,
        { warehouseId: doc.fromWarehouseId ?? null },
      );

      if (Number(result.shortfall) > 0) {
        const product = await tx.product.findUnique({
          where: { id: line.productId },
          select: { name: true },
        });
        throw new BadRequestException(
          `${product?.name ?? 'That product'} is short by ` +
            `${Number(result.shortfall)} in the warehouse it would leave. ` +
            'Stock cannot be transferred out of a place that does not hold it.',
        );
      }

      for (const allocation of result.allocations) {
        legs.push({
          productId: line.productId,
          qty: Number(allocation.quantity),
          // The lot's own cost, not a rate from the form.
          price: Number(allocation.rate),
          sourceItemId: line.sourceItemId,
          batchNumber: allocation.batchNumber,
          serialNumber: line.serialNumber,
          expiryDate: allocation.expiryDate,
        });
      }
    }

    return legs;
  }

  private async assertWarehouses(tenantId: string, ids: string[]) {
    const found = await this.prisma.warehouse.count({
      where: { id: { in: ids }, tenantId, deletedAt: null },
    });
    if (found !== new Set(ids).size) {
      throw new NotFoundException('One of those warehouses does not exist.');
    }
  }

  private async loadProducts(tx: any, tenantId: string, items: any[]) {
    const ids = [
      ...new Set(
        items.map((i) => String(i?.productId ?? '').trim()).filter(Boolean),
      ),
    ];
    if (ids.length === 0) {
      throw new BadRequestException('Every line needs a product.');
    }

    const products = await tx.product.findMany({
      where: { id: { in: ids }, tenantId, deletedAt: null },
    });
    if (products.length !== ids.length) {
      throw new NotFoundException('One of those products does not exist.');
    }

    return new Map<string, any>(products.map((p: any) => [p.id, p]));
  }
}
