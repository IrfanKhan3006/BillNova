import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { PrismaService } from '../../database/prisma.service';
import { StockService } from './stock.service';

/**
 * Warehouses (roadmap Phase 3).
 *
 * The model has existed since Phase 0 and had no way to create one, so every
 * movement ever written is "unlocated" -- which is correct for a
 * single-location business and the right default to keep.
 *
 * A WAREHOUSE IS NOT A LEDGER, UNLIKE A BANK ACCOUNT
 *
 * Bank accounts each got their own ledger, because a business with three
 * accounts wants three lines on its Balance Sheet. Warehouses deliberately do
 * not: stock in two godowns is one figure for Stock-in-Hand, and splitting it
 * into two ledgers would invite someone to reconcile them separately against
 * a single physical total. Location is a dimension of a movement, not an
 * account.
 */
@Injectable()
export class WarehousesService {
  constructor(
    private prisma: PrismaService,
    private stock: StockService,
  ) {}

  async list(tenantId: string) {
    const warehouses = await this.prisma.warehouse.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: [{ isDefault: 'desc' }, { name: 'asc' }],
    });

    if (warehouses.length === 0) return [];

    // How much is in each, derived -- never stored, for the same reason a
    // bank balance is not stored.
    const sums = await this.prisma.stockMovement.groupBy({
      by: ['warehouseId'],
      where: { tenantId },
      _sum: { quantity: true },
    });

    const byId = new Map(
      sums.map((s) => [s.warehouseId, Number(s._sum.quantity ?? 0)]),
    );

    return warehouses.map((w) => ({
      ...w,
      quantityOnHand: byId.get(w.id) ?? 0,
    }));
  }

  async create(tenantId: string, dto: any) {
    const name = String(dto?.name ?? '').trim();
    if (!name) throw new BadRequestException('A warehouse needs a name.');

    const existing = await this.prisma.warehouse.count({
      where: { tenantId, deletedAt: null },
    });

    return this.prisma.warehouse.create({
      data: {
        tenantId,
        name,
        code: String(dto?.code ?? '').trim() || null,
        address: String(dto?.address ?? '').trim() || null,
        // The first one is the default, whatever was asked for: a business
        // with one warehouse and no default would have every line land
        // unlocated, which is the bug this feature exists to fix.
        isDefault: existing === 0 ? true : Boolean(dto?.isDefault),
      },
    });
  }

  async update(tenantId: string, id: string, dto: any) {
    await this.find(tenantId, id);

    return this.prisma.warehouse.update({
      where: { id },
      data: {
        ...(dto?.name !== undefined ? { name: String(dto.name).trim() } : {}),
        ...(dto?.code !== undefined
          ? { code: String(dto.code).trim() || null }
          : {}),
        ...(dto?.address !== undefined
          ? { address: String(dto.address).trim() || null }
          : {}),
        ...(dto?.isActive !== undefined
          ? { isActive: Boolean(dto.isActive) }
          : {}),
        ...(dto?.isDefault !== undefined
          ? { isDefault: Boolean(dto.isDefault) }
          : {}),
      },
    });
  }

  /**
   * Switch one off. Refused while it still holds stock: a warehouse with 400
   * units in it that has been deleted leaves those units in the total with
   * nowhere to be, and no screen would ever show them again.
   */
  async remove(tenantId: string, id: string) {
    const warehouse = await this.find(tenantId, id);

    const held = await this.prisma.stockMovement.aggregate({
      where: { tenantId, warehouseId: id },
      _sum: { quantity: true },
    });

    const quantity = Number(held._sum.quantity ?? 0);
    if (quantity !== 0) {
      throw new BadRequestException(
        `${warehouse.name} still holds ${quantity} units. Transfer them out ` +
          'first; deleting it would leave that stock in your totals with ' +
          'nowhere to be.',
      );
    }

    return this.prisma.warehouse.update({
      where: { id },
      data: { deletedAt: new Date(), isActive: false, isDefault: false },
    });
  }

  /** The warehouse a line lands in when none is named. */
  async defaultFor(tenantId: string): Promise<string | null> {
    const w = await this.prisma.warehouse.findFirst({
      where: { tenantId, deletedAt: null, isActive: true, isDefault: true },
      select: { id: true },
    });
    return w?.id ?? null;
  }

  private async find(tenantId: string, id: string) {
    const w = await this.prisma.warehouse.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
    if (!w) throw new NotFoundException('That warehouse does not exist.');
    return w;
  }
}
