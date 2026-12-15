import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { PrismaService } from '../../database/prisma.service';

/**
 * Cost centres: which part of the business a cost or a revenue belongs to
 * (roadmap Phase 3).
 *
 * `JournalLine.costCentre` has existed since Phase 0 as a nullable string with
 * nothing validating it. This makes it a real dimension: codes come from a
 * list, are upper-cased on the way in, and are refused if the list does not
 * have them.
 *
 * WHY THE COLUMN STAYS A CODE RATHER THAN BECOMING AN ID
 *
 * Every journal line already has the column and a report grouping by it needs
 * no join. More usefully, a centre that gets renamed keeps its code, so it
 * keeps its history: "MKTG" entered last March still rolls up under the
 * centre now called "Brand & Marketing". An id would do the same, but at the
 * cost of a migration over every line ever written, for no gain.
 */
@Injectable()
export class CostCentresService {
  constructor(private prisma: PrismaService) {}

  /**
   * The code as it will be stored.
   *
   * Upper-cased and stripped of inner whitespace runs, because "mktg",
   * "MKTG " and "MK TG" being three centres is exactly the failure this
   * entity exists to prevent.
   */
  private normaliseCode(raw: unknown): string {
    return String(raw ?? '')
      .trim()
      .toUpperCase()
      .replace(/\s+/g, '_');
  }

  async list(tenantId: string, includeInactive = false) {
    const centres = await this.prisma.costCentre.findMany({
      where: {
        tenantId,
        deletedAt: null,
        ...(includeInactive ? {} : { isActive: true }),
      },
      orderBy: [{ code: 'asc' }],
    });

    if (centres.length === 0) return [];

    // WHAT EACH CENTRE TOOK -- AND WHY IT IS NOT sum(debit) - sum(credit)
    //
    // The first version of this reported exactly that, and dev showed what it
    // is worth: a centre that had spent 4,000 reported a net of 0. It is zero
    // by construction. Every line of a tagged entry carries the code --
    // deliberately, so each centre's slice of the journal balances on its own
    // -- so the debits and credits cancel and the figure is always nil.
    //
    // Worse, the list would then contradict the performance report sitting
    // one click away, which counts only income and expense heads. So this
    // counts the same way: what the centre cost, not what its entries summed
    // to.
    const sums = await this.prisma.journalLine.groupBy({
      by: ['costCentre', 'ledgerCode'],
      where: { tenantId, costCentre: { in: centres.map((c) => c.code) } },
      _sum: { debit: true, credit: true },
      _count: { _all: true },
    });

    const ledgers = await this.prisma.ledger.findMany({
      where: { tenantId, deletedAt: null },
      select: { code: true, nature: true },
    });
    const natureOf = new Map(ledgers.map((l) => [l.code, l.nature]));

    const byCode = new Map<string, { income: number; expense: number; lines: number }>();

    for (const row of sums) {
      const code = row.costCentre!;
      const entry = byCode.get(code) ?? { income: 0, expense: 0, lines: 0 };
      entry.lines += row._count._all;

      const nature = natureOf.get(row.ledgerCode);
      const debit = Number(row._sum.debit ?? 0);
      const credit = Number(row._sum.credit ?? 0);

      if (nature === 'EXPENSE') entry.expense += debit - credit;
      else if (nature === 'INCOME') entry.income += credit - debit;

      byCode.set(code, entry);
    }

    return centres.map((c) => {
      const totals = byCode.get(c.code);
      const income = Number((totals?.income ?? 0).toFixed(2));
      const expense = Number((totals?.expense ?? 0).toFixed(2));
      return {
        ...c,
        income,
        expense,
        /** Income less expenditure: positive is a contribution, negative a cost. */
        net: Number((income - expense).toFixed(2)),
        lines: totals?.lines ?? 0,
      };
    });
  }

  async create(tenantId: string, dto: any, userId?: string | null) {
    const code = this.normaliseCode(dto?.code ?? dto?.name);
    if (!code) throw new BadRequestException('A cost centre needs a code.');

    const name = String(dto?.name ?? '').trim();
    if (!name) throw new BadRequestException('A cost centre needs a name.');

    const existing = await this.prisma.costCentre.findFirst({
      where: { tenantId, code },
      select: { id: true, deletedAt: true, name: true },
    });
    if (existing && !existing.deletedAt) {
      throw new BadRequestException(
        `${code} is already in use by "${existing.name}".`,
      );
    }

    if (dto?.parentId) {
      await this.find(tenantId, dto.parentId);
    }

    // A deleted centre's code comes back rather than colliding: its old lines
    // still carry that code, and giving it to a different centre would merge
    // two unrelated histories under one name.
    if (existing?.deletedAt) {
      return this.prisma.costCentre.update({
        where: { id: existing.id },
        data: {
          deletedAt: null,
          isActive: true,
          name,
          parentId: dto?.parentId || null,
          description: String(dto?.description ?? '').trim() || null,
        },
      });
    }

    return this.prisma.costCentre.create({
      data: {
        tenantId,
        code,
        name,
        parentId: dto?.parentId || null,
        description: String(dto?.description ?? '').trim() || null,
        createdById: userId ?? null,
      },
    });
  }

  /**
   * Rename or re-parent one.
   *
   * The code cannot be changed. Every journal line that has ever been tagged
   * carries it, and changing it here would orphan all of them -- the centre
   * would show as empty and its spending would vanish from every report,
   * which is the kind of silence nobody investigates.
   */
  async update(tenantId: string, id: string, dto: any) {
    const centre = await this.find(tenantId, id);

    if (dto?.code && this.normaliseCode(dto.code) !== centre.code) {
      throw new BadRequestException(
        `A cost centre's code cannot change: every entry ever tagged ` +
          `${centre.code} carries it, and they would all be orphaned. ` +
          'Rename it instead, or make a new centre and stop using this one.',
      );
    }

    if (dto?.parentId) {
      if (dto.parentId === id) {
        throw new BadRequestException('A cost centre cannot be its own parent.');
      }
      await this.find(tenantId, dto.parentId);
      await this.assertNoCycle(tenantId, id, dto.parentId);
    }

    return this.prisma.costCentre.update({
      where: { id },
      data: {
        ...(dto?.name !== undefined ? { name: String(dto.name).trim() } : {}),
        ...(dto?.description !== undefined
          ? { description: String(dto.description).trim() || null }
          : {}),
        ...(dto?.parentId !== undefined
          ? { parentId: dto.parentId || null }
          : {}),
        ...(dto?.isActive !== undefined
          ? { isActive: Boolean(dto.isActive) }
          : {}),
      },
    });
  }

  /**
   * Retire one. Its entries stay tagged: they happened, and a report of last
   * year has to still show where last year's money went.
   */
  async remove(tenantId: string, id: string) {
    const centre = await this.find(tenantId, id);

    const children = await this.prisma.costCentre.count({
      where: { tenantId, parentId: id, deletedAt: null },
    });
    if (children > 0) {
      throw new BadRequestException(
        `${centre.name} has ${children} centre(s) under it. Move or retire ` +
          'those first, or their spending would roll up to nothing.',
      );
    }

    return this.prisma.costCentre.update({
      where: { id },
      data: { deletedAt: new Date(), isActive: false },
    });
  }

  /**
   * Turns whatever a caller passed into a code that exists, or refuses.
   *
   * This is the gate. Every write path that accepts a cost centre goes
   * through it, which is what stops the column drifting back into free text.
   * Returns null for an absent centre, because tagging is optional -- most
   * businesses never use one.
   */
  async resolveCode(
    tenantId: string,
    value: string | null | undefined,
    tx: any = this.prisma,
  ): Promise<string | null> {
    const code = this.normaliseCode(value);
    if (!code) return null;

    const centre = await tx.costCentre.findFirst({
      where: { tenantId, code, deletedAt: null },
      select: { code: true, isActive: true, name: true },
    });

    if (!centre) {
      throw new BadRequestException(
        `There is no cost centre with the code ${code}. Add it first — the ` +
          'codes have to come from a list, or "Marketing" and "marketing" ' +
          'become two centres and neither report adds up.',
      );
    }
    if (!centre.isActive) {
      throw new BadRequestException(
        `${centre.name} (${code}) is retired, so new entries cannot be tagged to it.`,
      );
    }

    return centre.code;
  }

  private async find(tenantId: string, id: string) {
    const centre = await this.prisma.costCentre.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
    if (!centre) throw new NotFoundException('That cost centre does not exist.');
    return centre;
  }

  /** Stops A→B→A, which would make a roll-up recurse forever. */
  private async assertNoCycle(
    tenantId: string,
    id: string,
    parentId: string,
  ): Promise<void> {
    let cursor: string | null = parentId;
    const seen = new Set<string>([id]);

    while (cursor) {
      if (seen.has(cursor)) {
        throw new BadRequestException(
          'That would put the cost centre inside itself.',
        );
      }
      seen.add(cursor);

      const parent: { parentId: string | null } | null =
        await this.prisma.costCentre.findFirst({
          where: { id: cursor, tenantId },
          select: { parentId: true },
        });
      cursor = parent?.parentId ?? null;
    }
  }
}
