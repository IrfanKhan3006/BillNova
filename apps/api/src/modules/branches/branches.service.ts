import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DEFAULT_PREFIXES } from '@billnova/billing-engine';

import { PrismaService } from '../../database/prisma.service';

/**
 * Branches: the other shop (roadmap Phase 4).
 *
 * WHY A BRANCH IS NOT A SECOND BUSINESS
 *
 * Two shops in one state share a GSTIN. They file one GSTR-1 between them,
 * they have one Trial Balance, and their stock is one pool the owner moves
 * between godowns. Making each a tenant would split all of that and then ask
 * the owner to add it back up by hand every month -- and the figure they
 * arrived at would not be the figure on the return.
 *
 * A branch in another state is a separate GST registration, which genuinely is
 * a separate set of books. That case is already served: it is a second
 * business, which `TenantMembership` lets one login hold. So this model covers
 * only the same-registration case, and `stateCode` exists to be checked
 * against the tenant's rather than to enable a second one.
 *
 * WHY IT REUSES COST CENTRES
 *
 * A branch is a dimension on the journal -- which part of the business this
 * entry belongs to -- and that dimension already exists, is already validated
 * against a list, and already has a performance report behind it. So each
 * branch owns a cost centre, documents raised there post with that code on
 * every line, and "what did Pune make last quarter" is answered by the report
 * that shipped in Phase 3. No second column on `journal_lines`, no second
 * reporting stack, and the branch P&L can never disagree with the cost-centre
 * one because they are the same query.
 *
 * What is genuinely new is therefore small: its own number series, so a bill
 * says which shop raised it, its own address on that bill, and its own
 * godown so a Pune sale does not relieve Mumbai's stock.
 */
@Injectable()
export class BranchesService {
  constructor(private prisma: PrismaService) {}

  /**
   * The code as stored: short, upper-cased, no inner spaces. It goes on every
   * document number this branch ever issues, which is why it cannot change
   * afterwards and why it is kept to a length that still reads as a prefix.
   */
  private normaliseCode(raw: unknown): string {
    return String(raw ?? '')
      .trim()
      .toUpperCase()
      .replace(/\s+/g, '')
      .replace(/[^A-Z0-9]/g, '');
  }

  async list(tenantId: string, includeInactive = false) {
    // `includeInactive` has to lift the `deletedAt` filter too, not just the
    // `isActive` one. Closing a branch sets both, so filtering on deletedAt
    // unconditionally made "show closed branches" return the same list as
    // without it -- and left the Reopen button with nothing to appear on.
    const branches = await this.prisma.branch.findMany({
      where: {
        tenantId,
        ...(includeInactive ? {} : { deletedAt: null, isActive: true }),
      },
      orderBy: [{ isDefault: 'desc' }, { code: 'asc' }],
      include: {
        warehouse: { select: { id: true, name: true } },
        series: {
          where: { deletedAt: null },
          select: { documentType: true, prefix: true, nextNumber: true },
        },
      },
    });

    if (branches.length === 0) return [];

    // How much each branch has billed. Counted off the invoices stamped with
    // the branch, not off its cost centre: the invoice count is a fact about
    // documents, and a branch whose accounting is switched off still has them.
    const billed = await this.prisma.invoice.groupBy({
      by: ['branchId'],
      where: {
        tenantId,
        deletedAt: null,
        status: { notIn: ['DRAFT', 'VOID'] },
        branchId: { in: branches.map((b) => b.id) },
      },
      _sum: { totalAmount: true },
      _count: { _all: true },
    });
    const byBranch = new Map(billed.map((r) => [r.branchId, r]));

    return branches.map((b) => {
      const row = byBranch.get(b.id);
      return {
        ...b,
        invoiceCount: row?._count._all ?? 0,
        billed: Number(row?._sum.totalAmount ?? 0),
      };
    });
  }

  /**
   * Adds a branch, its cost centre and its number series, in one transaction.
   *
   * All three or none: a branch without a series cannot issue a bill, and a
   * branch without a cost centre posts its entries untagged, which is exactly
   * the silent half-configured state this is meant to avoid.
   */
  async create(tenantId: string, dto: any, userId?: string | null) {
    const code = this.normaliseCode(dto?.code);
    if (!code) {
      throw new BadRequestException(
        'A branch needs a short code — it becomes the prefix on its bills, ' +
          'like MUM-INV-00001.',
      );
    }
    if (code.length > 10) {
      throw new BadRequestException(
        'A branch code of more than 10 characters makes an unreadable bill ' +
          'number. Use something like MUM or PUNE.',
      );
    }

    const name = String(dto?.name ?? '').trim();
    if (!name) throw new BadRequestException('A branch needs a name.');

    const existing = await this.prisma.branch.findFirst({
      where: { tenantId, code },
      select: { id: true, name: true, deletedAt: true },
    });
    if (existing && !existing.deletedAt) {
      throw new BadRequestException(
        `${code} is already in use by "${existing.name}".`,
      );
    }
    // Unlike a cost centre, a retired branch's code is NOT handed back. Its
    // old bills carry it, and a customer holding MUM-INV-00042 must be able to
    // be told which shop issued it years later.
    if (existing?.deletedAt) {
      throw new BadRequestException(
        `${code} belonged to a branch that has been closed. Its bills still ` +
          'carry that prefix, so the code cannot be reused. Reopen that ' +
          'branch instead, or pick another code.',
      );
    }

    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { stateCode: true, invoicePrefix: true, advancePrefix: true },
    });

    const stateCode = String(dto?.stateCode ?? '').trim() || null;
    if (stateCode && tenant?.stateCode && stateCode !== tenant.stateCode) {
      throw new BadRequestException(
        `A branch in state ${stateCode} is a separate GST registration, not a ` +
          `branch of a business registered in ${tenant.stateCode}. It files ` +
          'its own return and keeps its own books, so add it as a second ' +
          'business instead — one login can hold both.',
      );
    }

    if (dto?.warehouseId) await this.findWarehouse(tenantId, dto.warehouseId);

    const activeCount = await this.prisma.branch.count({
      where: { tenantId, deletedAt: null, isActive: true },
    });

    return this.prisma.$transaction(async (tx) => {
      // The branch's dimension on the journal. Upserted through the cost
      // centre service so it goes through the same normalisation and
      // uniqueness check as a hand-made one.
      const centreCode = `BR_${code}`;
      const centre = await tx.costCentre.findFirst({
        where: { tenantId, code: centreCode },
        select: { id: true, deletedAt: true },
      });
      if (centre?.deletedAt) {
        await tx.costCentre.update({
          where: { id: centre.id },
          data: { deletedAt: null, isActive: true, name },
        });
      } else if (!centre) {
        await tx.costCentre.create({
          data: {
            tenantId,
            code: centreCode,
            name,
            description: `Branch ${code}`,
            createdById: userId ?? null,
          },
        });
      }

      const branch = await tx.branch.create({
        data: {
          tenantId,
          code,
          name,
          address: String(dto?.address ?? '').trim() || null,
          phone: String(dto?.phone ?? '').trim() || null,
          stateCode,
          costCentreCode: centreCode,
          warehouseId: dto?.warehouseId || null,
          // The first branch is the default, so a business that adds one does
          // not have to also remember to mark it.
          isDefault: activeCount === 0,
          createdById: userId ?? null,
        },
      });

      // Its own series, starting at 1.
      //
      // INVOICE and ADVANCE, and no others. Those two are what `invoices`
      // draws from and they have to come as a pair: an advance bill is
      // renumbered into the regular series when it settles, so a branch with
      // one and not the other would issue MUM-ADV-00001 and then convert it
      // into a head-office INV number.
      //
      // The other eleven document types are left alone deliberately. They
      // cannot stamp a branch yet, so seeding them would put rows in
      // `number_series` that nothing reads -- the column-with-no-writer
      // problem this codebase keeps having, created rather than solved. When
      // purchases or challans learn about branches, they seed here.
      await tx.numberSeries.createMany({
        data: [
          {
            tenantId,
            branchId: branch.id,
            documentType: 'INVOICE',
            prefix: `${code}-${tenant?.invoicePrefix || DEFAULT_PREFIXES.INVOICE}`,
            nextNumber: 1,
          },
          {
            tenantId,
            branchId: branch.id,
            documentType: 'ADVANCE',
            prefix: `${code}-${tenant?.advancePrefix || DEFAULT_PREFIXES.ADVANCE}`,
            nextNumber: 1,
          },
        ],
      });

      return branch;
    });
  }

  /**
   * Edits one. The code is fixed: every bill this branch has issued carries
   * it, and changing it would leave those numbers pointing at a prefix that no
   * branch claims.
   */
  async update(tenantId: string, id: string, dto: any) {
    const branch = await this.find(tenantId, id);

    if (dto?.code && this.normaliseCode(dto.code) !== branch.code) {
      throw new BadRequestException(
        `A branch's code cannot change: every bill numbered ${branch.code}-… ` +
          'carries it. Close this branch and open another if the business ' +
          'has genuinely moved.',
      );
    }

    if (dto?.warehouseId) await this.findWarehouse(tenantId, dto.warehouseId);

    const updated = await this.prisma.branch.update({
      where: { id },
      data: {
        ...(dto?.name !== undefined ? { name: String(dto.name).trim() } : {}),
        ...(dto?.address !== undefined
          ? { address: String(dto.address).trim() || null }
          : {}),
        ...(dto?.phone !== undefined
          ? { phone: String(dto.phone).trim() || null }
          : {}),
        ...(dto?.warehouseId !== undefined
          ? { warehouseId: dto.warehouseId || null }
          : {}),
        ...(dto?.isActive !== undefined
          ? { isActive: Boolean(dto.isActive) }
          : {}),
      },
    });

    // The cost centre is the branch under another name, so a rename follows.
    if (dto?.name !== undefined && branch.costCentreCode) {
      await this.prisma.costCentre.updateMany({
        where: { tenantId, code: branch.costCentreCode },
        data: { name: updated.name },
      });
    }

    return updated;
  }

  /** Which branch new documents default to when the request names none. */
  async setDefault(tenantId: string, id: string) {
    const branch = await this.find(tenantId, id);
    if (!branch.isActive) {
      throw new BadRequestException(
        `${branch.name} is closed, so it cannot be the default branch.`,
      );
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.branch.updateMany({
        where: { tenantId, isDefault: true },
        data: { isDefault: false },
      });
      return tx.branch.update({
        where: { id },
        data: { isDefault: true },
      });
    });
  }

  /**
   * Closes one. Its documents keep pointing at it: they were raised there,
   * and a bill has to still say which shop issued it.
   */
  async remove(tenantId: string, id: string) {
    const branch = await this.find(tenantId, id);

    const others = await this.prisma.branch.count({
      where: { tenantId, deletedAt: null, isActive: true, id: { not: id } },
    });
    if (branch.isDefault && others > 0) {
      throw new BadRequestException(
        `${branch.name} is the default branch. Make another branch the ` +
          'default first, or new documents would have nowhere to go.',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const closed = await tx.branch.update({
        where: { id },
        data: { deletedAt: new Date(), isActive: false, isDefault: false },
      });

      // The series goes with it. `generateDocumentNumber` refuses outright for
      // a branch with no series rather than falling back to the business-wide
      // one, so this is what stops a closed branch quietly issuing bills under
      // the head-office prefix.
      await tx.numberSeries.updateMany({
        where: { tenantId, branchId: id, deletedAt: null },
        data: { deletedAt: new Date() },
      });

      // The cost centre is retired too, so it stops appearing in the list of
      // things a new entry can be tagged to. Its history stays: every line
      // ever tagged keeps the code, which is the whole reason the code is the
      // key rather than the id.
      if (branch.costCentreCode) {
        await tx.costCentre.updateMany({
          where: { tenantId, code: branch.costCentreCode, deletedAt: null },
          data: { deletedAt: new Date(), isActive: false },
        });
      }

      return closed;
    });
  }

  /**
   * Reopens a closed branch, with its series and its cost centre.
   *
   * This exists because `remove` and `resolve` both tell the person to reopen
   * the branch, and an error message that recommends an action the API does
   * not offer is worse than no message at all.
   *
   * The series comes back as it was -- `nextNumber` is untouched by closing --
   * so a reopened Pune carries on from PUN-INV-00043 rather than restarting at
   * 1 and colliding with its own history.
   */
  async reopen(tenantId: string, id: string) {
    const branch = await this.prisma.branch.findFirst({
      where: { id, tenantId },
    });
    if (!branch) throw new NotFoundException('That branch does not exist.');
    if (!branch.deletedAt && branch.isActive) return branch;

    return this.prisma.$transaction(async (tx) => {
      await tx.numberSeries.updateMany({
        where: { tenantId, branchId: id },
        data: { deletedAt: null },
      });

      if (branch.costCentreCode) {
        await tx.costCentre.updateMany({
          where: { tenantId, code: branch.costCentreCode },
          data: { deletedAt: null, isActive: true },
        });
      }

      return tx.branch.update({
        where: { id },
        data: { deletedAt: null, isActive: true },
      });
    });
  }

  /**
   * Turns whatever a document request passed into the branch it will be
   * stamped with, or null for a business that does not use branches.
   *
   * This is the gate every write path goes through. It returns the whole
   * branch, not an id, because the caller needs three things off it at once:
   * the id to stamp, the cost centre to post with, and the godown to relieve.
   */
  async resolve(
    tenantId: string,
    branchId: string | null | undefined,
    tx: any = this.prisma,
  ) {
    const id = String(branchId ?? '').trim();

    if (!id) {
      // No branch named. A business with branches configured falls back to
      // its default, so existing callers that know nothing about branches
      // keep working and their documents are still attributed somewhere. A
      // business with none gets null, which is every tenant today.
      return tx.branch.findFirst({
        where: { tenantId, deletedAt: null, isActive: true, isDefault: true },
      });
    }

    // Deliberately NOT filtered on `deletedAt`. A closed branch still exists
    // and the person is probably looking at a stale screen; telling them it
    // "does not exist" sends them hunting for a data problem instead of
    // reopening the branch. Dev said exactly that before this was fixed.
    const branch = await tx.branch.findFirst({ where: { id, tenantId } });

    if (!branch) throw new NotFoundException('That branch does not exist.');
    if (branch.deletedAt || !branch.isActive) {
      throw new BadRequestException(
        `${branch.name} is closed, so documents cannot be raised there. ` +
          'Reopen it first, or raise this one at another branch.',
      );
    }

    return branch;
  }

  /**
   * The cost centre a document already stamped with `branchId` posts under.
   *
   * Strict where `resolve` is lenient: a null branch gives null, never the
   * default branch. A bill raised before branches existed must not acquire one
   * when it is edited -- that would move a past sale into a branch's figures
   * and change a period the tenant may already have reported.
   */
  async costCentreFor(
    tenantId: string,
    branchId: string | null | undefined,
    tx: any = this.prisma,
  ): Promise<string | null> {
    if (!branchId) return null;

    const branch = await tx.branch.findFirst({
      where: { id: branchId, tenantId },
      select: { costCentreCode: true },
    });

    return branch?.costCentreCode ?? null;
  }

  private async find(tenantId: string, id: string) {
    const branch = await this.prisma.branch.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
    if (!branch) throw new NotFoundException('That branch does not exist.');
    return branch;
  }

  private async findWarehouse(tenantId: string, warehouseId: string) {
    const warehouse = await this.prisma.warehouse.findFirst({
      where: { id: warehouseId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!warehouse) {
      throw new NotFoundException('That godown does not exist.');
    }
    return warehouse;
  }
}
