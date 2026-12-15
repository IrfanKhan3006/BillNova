import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import {
  resolveProductGst,
  resolveProductGstPatch,
} from '../../common/utils/product-gst.util';

@Injectable()
export class ProductsService {
  constructor(private prisma: PrismaService) {}

  // ─── Categories ────────────────────────────────────────────────────────────
  async listCategories(tenantId: string) {
    return this.prisma.productCategory.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { name: 'asc' },
    });
  }

  async createCategory(tenantId: string, data: any) {
    return this.prisma.productCategory.create({
      data: {
        tenantId,
        name: data.name,
        description: data.description,
      },
    });
  }

  async updateCategory(tenantId: string, id: string, data: any) {
    const category = await this.prisma.productCategory.findFirst({
      where: { id, tenantId, deletedAt: null },
    });

    if (!category) {
      throw new NotFoundException('Category not found.');
    }

    return this.prisma.productCategory.update({
      where: { id },
      data: {
        name: data.name,
        description: data.description,
      },
    });
  }

  async removeCategory(tenantId: string, id: string) {
    const category = await this.prisma.productCategory.findFirst({
      where: { id, tenantId, deletedAt: null },
    });

    if (!category) {
      throw new NotFoundException('Category not found.');
    }

    return this.prisma.productCategory.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
  }

  // ─── Products ─────────────────────────────────────────────────────────────
  async list(tenantId: string, search?: string, categoryId?: string) {
    const where: any = {
      tenantId,
      deletedAt: null,
    };

    if (categoryId) {
      where.categoryId = categoryId;
    }

    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { sku: { contains: search, mode: 'insensitive' } },
        { barcode: { contains: search, mode: 'insensitive' } },
      ];
    }

    return this.prisma.product.findMany({
      where,
      include: { category: true },
      orderBy: { name: 'asc' },
    });
  }

  async findOne(tenantId: string, id: string) {
    const product = await this.prisma.product.findFirst({
      where: { id, tenantId, deletedAt: null },
      include: { category: true },
    });

    if (!product) {
      throw new NotFoundException('Product not found.');
    }

    return product;
  }

  async create(tenantId: string, data: any) {
    if (data.categoryId) {
      const category = await this.prisma.productCategory.findFirst({
        where: { id: data.categoryId, tenantId, deletedAt: null },
      });
      if (!category) {
        throw new NotFoundException('Selected category not found.');
      }
    }

    const gst = resolveProductGst(data);

    return this.prisma.product.create({
      data: {
        tenantId,
        categoryId: data.categoryId || null,
        name: data.name,
        sku: data.sku || null,
        barcode: data.barcode || null,
        description: data.description || null,
        salesPrice: data.salesPrice ?? 0,
        purchasePrice: data.purchasePrice ?? 0,
        taxRate: data.taxRate ?? 0,
        unit: gst.unit ?? 'PCS',
        stock: data.stock ?? 0,
        // Validated, not just trimmed: "61" and "6109abc" used to be stored
        // and only surfaced eight months later, when a return was rejected.
        hsnCode: gst.hsnCode,
        isService: data.isService ?? false,

        // Inventory tracking. 'NONE' is the default and the right answer for
        // most products -- asking for a batch on everything teaches the user
        // to type "-" into the box, which fills the column with data that
        // looks real and is not.
        trackingMode: data.trackingMode ?? 'NONE',
        tracksExpiry: data.tracksExpiry ?? false,
        reorderLevel: data.reorderLevel ?? null,
        reorderQuantity: data.reorderQuantity ?? null,
      },
    });
  }

  async update(tenantId: string, id: string, data: any) {
    await this.findOne(tenantId, id);

    if (data.categoryId) {
      const category = await this.prisma.productCategory.findFirst({
        where: { id: data.categoryId, tenantId, deletedAt: null },
      });
      if (!category) {
        throw new NotFoundException('Selected category not found.');
      }
    }

    const { warning: _warning, ...gstPatch } = resolveProductGstPatch(data);

    return this.prisma.product.update({
      where: { id },
      data: {
        categoryId: data.categoryId !== undefined ? data.categoryId : undefined,
        name: data.name,
        sku: data.sku,
        barcode: data.barcode,
        description: data.description,
        salesPrice: data.salesPrice,
        purchasePrice: data.purchasePrice,
        taxRate: data.taxRate,
        stock: data.stock,
        ...gstPatch,
        isService: data.isService !== undefined ? data.isService : undefined,

        trackingMode:
          data.trackingMode !== undefined ? data.trackingMode : undefined,
        tracksExpiry:
          data.tracksExpiry !== undefined ? data.tracksExpiry : undefined,
        // null is meaningful here -- it switches the reorder alert off -- so
        // it must pass through, and only `undefined` means "leave alone".
        reorderLevel:
          data.reorderLevel !== undefined ? data.reorderLevel : undefined,
        reorderQuantity:
          data.reorderQuantity !== undefined ? data.reorderQuantity : undefined,
      },
    });
  }

  async remove(tenantId: string, id: string) {
    await this.findOne(tenantId, id);

    return this.prisma.product.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
  }
}
