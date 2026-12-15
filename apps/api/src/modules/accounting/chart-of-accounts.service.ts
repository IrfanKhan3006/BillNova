import { Injectable, BadRequestException } from '@nestjs/common';
import {
  DEFAULT_CHART_OF_ACCOUNTS,
  DEFAULT_POSTING_MAP,
  type Ledger as EngineLedger,
  type LedgerNature,
  type PostingMap,
  type PostingSlot,
  validateChartOfAccounts,
} from '@billnova/billing-engine';

import { PrismaService } from '../../database/prisma.service';

/**
 * The tenant's Chart of Accounts, and the posting map that points the engine's
 * slots at it.
 *
 * The chart itself is data in `packages/billing-engine/src/chart-of-accounts.ts`
 * -- groups, ledgers, natures, which ones are reserved -- because the posting
 * rulebook refers to ledgers by `code`, so a tenant can rename or re-group any
 * ledger without touching the engine. This class copies that data into the
 * tenant's own rows and reads it back.
 *
 * Seeding is idempotent and additive. It is safe to run on a tenant that
 * already has a chart: existing rows are left exactly as the tenant edited
 * them, and only missing codes are inserted. That matters because the chart
 * gains ledgers over time (Phase 2 adds TDS heads, Phase 3 adds Expense
 * groups) and re-seeding has to be the way they arrive, not a migration that
 * overwrites a tenant's renames.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * The default chart has NOT been reviewed by a practising CA (roadmap R6).
 * That is why `Tenant.accountingEnabled` exists and defaults to false: every
 * tenant's documents post to the ledger, so the data is real and complete,
 * but no tenant sees a statement derived from an un-reviewed chart until
 * someone switches them on. The open questions are listed at the bottom of
 * chart-of-accounts.ts.
 * ──────────────────────────────────────────────────────────────────────────
 */

/** A ledger row as the posting layer needs it. */
export interface ResolvedLedger {
  id: string;
  code: string;
  name: string;
  nature: LedgerNature;
  isPartyLedger: boolean;
}

@Injectable()
export class ChartOfAccountsService {
  constructor(private prisma: PrismaService) {}

  /**
   * Seeds the default chart for a tenant, inserting only what is missing.
   *
   * Groups are inserted parents-first so `parentId` can be resolved in one
   * pass without a second update. The engine's chart is validated before
   * anything is written -- a chart with a ledger pointing at a group that does
   * not exist would otherwise half-seed and leave the tenant unable to post.
   */
  async seed(
    tenantId: string,
    tx: any = this.prisma,
  ): Promise<{ groupsCreated: number; ledgersCreated: number }> {
    const problems = validateChartOfAccounts();
    if (problems.length > 0) {
      throw new BadRequestException(
        `The default chart of accounts is not valid, so it was not seeded: ${problems.join('; ')}`,
      );
    }

    const chart = DEFAULT_CHART_OF_ACCOUNTS;

    const existingGroups = await tx.ledgerGroup.findMany({
      where: { tenantId },
      select: { id: true, code: true },
    });
    const groupIdByCode = new Map<string, string>(
      existingGroups.map((g: any) => [g.code, g.id]),
    );

    let groupsCreated = 0;

    // Parents before children. `DEFAULT_LEDGER_GROUPS` is already written in
    // that order, but relying on the literal's order would make reordering it
    // a silent breakage, so the pass repeats until nothing more can be placed.
    const pending = chart.groups.filter((g) => !groupIdByCode.has(g.code));
    let remaining = [...pending];

    while (remaining.length > 0) {
      const placeable = remaining.filter(
        (g) => g.parent === null || groupIdByCode.has(g.parent),
      );

      if (placeable.length === 0) {
        throw new BadRequestException(
          `Chart of accounts has groups whose parents cannot be resolved: ${remaining
            .map((g) => g.code)
            .join(', ')}`,
        );
      }

      // One insert per level of the tree, not one per group. A child needs its
      // parent's id, so the levels cannot be collapsed -- but the groups
      // *within* a level are independent, and inserting them one at a time was
      // what made seeding 40 sequential round trips to Neon. On a pooled
      // connection from the app server that is 4-8 seconds, which overran
      // Prisma's 5s transaction timeout and made the first invoice of every
      // accounting-enabled tenant fail with P2028.
      const created = await tx.ledgerGroup.createMany({
        data: placeable.map((g) => ({
          tenantId,
          code: g.code,
          name: g.name,
          nature: g.nature,
          parentId: g.parent ? groupIdByCode.get(g.parent)! : null,
          isReserved: Boolean(g.reserved),
          sortOrder: chart.groups.indexOf(g),
        })),
        // Two requests seeding the same fresh tenant at once would otherwise
        // collide on the unique (tenantId, code). Skipping the duplicate is
        // right: whichever request wrote the row, the row is correct, and the
        // read below picks up the winner's id either way.
        skipDuplicates: true,
      });
      groupsCreated += created.count;

      // Read the ids back rather than trusting createMany, which does not
      // return them -- and which, with skipDuplicates, may not have written
      // every row.
      const placed = await tx.ledgerGroup.findMany({
        where: { tenantId, code: { in: placeable.map((g) => g.code) } },
        select: { id: true, code: true },
      });
      for (const row of placed) groupIdByCode.set(row.code, row.id);

      remaining = remaining.filter((g) => !groupIdByCode.has(g.code));

      // A level that resolved nothing would spin forever. That needs the
      // database to have refused every row for a reason skipDuplicates hides,
      // so it is a real fault rather than a retry case.
      if (placed.length === 0) {
        throw new BadRequestException(
          `Chart of accounts groups could not be written for tenant ${tenantId}: ` +
            placeable.map((g) => g.code).join(', '),
        );
      }
    }

    const existingLedgers = await tx.ledger.findMany({
      where: { tenantId },
      select: { code: true },
    });
    const have = new Set<string>(existingLedgers.map((l: any) => l.code));

    const wanted = chart.ledgers.filter((l) => !have.has(l.code));

    // Every group is resolved before anything is written, so a chart naming a
    // group that does not exist is refused without half-seeding the ledgers.
    for (const ledger of wanted) {
      if (!groupIdByCode.get(ledger.group)) {
        throw new BadRequestException(
          `Ledger ${ledger.code} names group ${ledger.group}, which is not in the chart.`,
        );
      }
    }

    const { count: ledgersCreated } = await tx.ledger.createMany({
      data: wanted.map((l) => ({
        tenantId,
        code: l.code,
        name: l.name,
        groupId: groupIdByCode.get(l.group)!,
        nature: l.nature,
        isPartyLedger: Boolean(l.isPartyLedger),
        isReserved: Boolean(l.reserved),
        sortOrder: chart.ledgers.indexOf(l),
      })),
      skipDuplicates: true,
    });

    return { groupsCreated, ledgersCreated };
  }

  /** Whether this tenant has a chart at all. Posting needs one. */
  async isSeeded(tenantId: string, tx: any = this.prisma): Promise<boolean> {
    const count = await tx.ledger.count({ where: { tenantId } });
    return count > 0;
  }

  /**
   * Seeds on first use.
   *
   * Posting cannot wait for an admin to press a button: the first invoice a
   * new tenant raises has to land in a ledger. Calling this from the posting
   * path means a tenant created before Phase 1 shipped gets its chart the
   * first time it bills, with no migration over 17 tenants and no window
   * where a document posts nowhere.
   *
   * WHY THE SEED DOES NOT JOIN THE CALLER'S TRANSACTION
   * The caller is usually mid-way through saving a document, and that
   * transaction has a 5s budget it has to spend on the document. Seeding 40
   * rows inside it put the whole save over the limit on a fresh tenant, and
   * Prisma's P2028 aborts the transaction rather than the statement -- so the
   * invoice failed even though `postDocumentSoftly` was meant to let a posting
   * failure pass. Writing the chart on its own connection keeps the document's
   * budget intact.
   *
   * Committing the chart separately is safe, and is in fact what we want. The
   * chart is tenant master data, not part of the document: it is idempotent,
   * additive, and valid on its own. If the document then rolls back, the
   * tenant is left holding a correct empty chart, which is the state the next
   * attempt wants anyway. The reverse -- rolling the chart back with the
   * document -- buys nothing and costs the retry.
   *
   * The check still runs on the caller's `tx`, so a caller that has just
   * seeded inside its own transaction is not made to seed twice.
   */
  async ensureSeeded(tenantId: string, tx: any = this.prisma): Promise<void> {
    if (!(await this.isSeeded(tenantId, tx))) {
      await this.seed(tenantId, this.prisma);
      return;
    }

    // A SEEDED TENANT IS NOT A FINISHED TENANT
    //
    // `seed` has always been additive -- it skips the groups and ledgers that
    // already exist -- but this method short-circuited on "has any ledger at
    // all", so that additive path was unreachable for every tenant created
    // before a new reserved ledger was added to the chart. R9 proved it the
    // hard way: `CLOSING_STOCK` and `OPENING_STOCK` went into the default
    // chart, and the first closing-stock posting on dev failed with "this
    // business has no ledger CLOSING_STOCK in its chart of accounts". Nothing
    // was wrong with the posting; nothing had ever backfilled the chart.
    //
    // It is cheap to get right: the reserved ledgers are the handful the
    // engine itself names, so if the tenant holds fewer than the chart defines
    // the additive seed runs and fills the gap. A tenant's own ledgers are
    // untouched, and so is a reserved one they have renamed.
    const expected = DEFAULT_CHART_OF_ACCOUNTS.ledgers.filter(
      (l) => l.reserved,
    ).length;
    const held = await tx.ledger.count({
      where: { tenantId, isReserved: true, deletedAt: null },
    });

    if (held < expected) await this.seed(tenantId, this.prisma);
  }

  /** Every ledger, keyed by code, for the posting layer. */
  async ledgersByCode(
    tenantId: string,
    tx: any = this.prisma,
  ): Promise<Map<string, ResolvedLedger>> {
    const rows = await tx.ledger.findMany({
      where: { tenantId, deletedAt: null },
      select: {
        id: true,
        code: true,
        name: true,
        nature: true,
        isPartyLedger: true,
      },
    });

    return new Map<string, ResolvedLedger>(
      rows.map((r: any) => [
        r.code,
        {
          id: r.id,
          code: r.code,
          name: r.name,
          nature: r.nature as LedgerNature,
          isPartyLedger: r.isPartyLedger,
        },
      ]),
    );
  }

  /**
   * The tenant's posting map: the defaults, with their own overrides applied.
   *
   * A tenant on the default chart has no rows in `posting_map_entries` at all,
   * which is deliberate -- the absence of configuration is not something that
   * has to be seeded, and it means Phase 1 ships without writing 19 rows for
   * each of 17 tenants.
   */
  async postingMap(tenantId: string, tx: any = this.prisma): Promise<PostingMap> {
    const overrides = await tx.postingMapEntry.findMany({
      where: { tenantId },
      select: { slot: true, ledgerCode: true },
    });

    const map: PostingMap = { ...DEFAULT_POSTING_MAP };

    for (const o of overrides) {
      map[o.slot as PostingSlot] = o.ledgerCode;
    }

    return map;
  }

  /**
   * Points a slot at a different ledger for this tenant.
   *
   * The ledger has to exist, and the check is here rather than in a DTO: a
   * slot aimed at a ledger code that is not in the tenant's chart would make
   * every document of that type fail to post, and it would fail at billing
   * time rather than at configuration time.
   */
  async setSlot(
    tenantId: string,
    slot: string,
    ledgerCode: string,
  ): Promise<void> {
    if (!(slot in DEFAULT_POSTING_MAP)) {
      throw new BadRequestException(`"${slot}" is not a posting slot.`);
    }

    const ledger = await this.prisma.ledger.findFirst({
      where: { tenantId, code: ledgerCode, deletedAt: null },
      select: { id: true },
    });
    if (!ledger) {
      throw new BadRequestException(
        `No ledger "${ledgerCode}" in this chart of accounts.`,
      );
    }

    await this.prisma.postingMapEntry.upsert({
      where: { tenantId_slot: { tenantId, slot } },
      create: { tenantId, slot, ledgerCode },
      update: { ledgerCode },
    });
  }

  /** The chart as a tree, for the UI. */
  async tree(tenantId: string) {
    const [groups, ledgers] = await Promise.all([
      this.prisma.ledgerGroup.findMany({
        where: { tenantId },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      }),
      this.prisma.ledger.findMany({
        where: { tenantId, deletedAt: null },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      }),
    ]);

    const ledgersByGroup = new Map<string, any[]>();
    for (const l of ledgers) {
      const list = ledgersByGroup.get(l.groupId) ?? [];
      list.push(l);
      ledgersByGroup.set(l.groupId, list);
    }

    const childrenOf = (parentId: string | null): any[] =>
      groups
        .filter((g) => g.parentId === parentId)
        .map((g) => ({
          ...g,
          ledgers: ledgersByGroup.get(g.id) ?? [],
          children: childrenOf(g.id),
        }));

    return childrenOf(null);
  }

  /** Flat ledger list, for a voucher form's ledger picker. */
  async listLedgers(tenantId: string) {
    return this.prisma.ledger.findMany({
      where: { tenantId, deletedAt: null, isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: {
        id: true,
        code: true,
        name: true,
        nature: true,
        isPartyLedger: true,
        isReserved: true,
        group: { select: { code: true, name: true } },
      },
    });
  }

  /**
   * Creates a ledger the tenant has asked for, under an existing group.
   *
   * `nature` is taken from the group rather than from the request. A ledger
   * whose nature disagreed with its group would be filed in one statement and
   * totalled in another, and the engine's own validator treats that as a
   * malformed chart.
   */
  async createLedger(
    tenantId: string,
    input: { code: string; name: string; groupCode: string; openingBalance?: number },
  ) {
    const code = input.code.trim().toUpperCase().replace(/\s+/g, '_');
    if (!code) throw new BadRequestException('A ledger needs a code.');

    const group = await this.prisma.ledgerGroup.findFirst({
      where: { tenantId, code: input.groupCode },
    });
    if (!group) {
      throw new BadRequestException(`No group "${input.groupCode}".`);
    }

    const clash = await this.prisma.ledger.findFirst({
      where: { tenantId, code },
      select: { id: true },
    });
    if (clash) {
      throw new BadRequestException(`A ledger "${code}" already exists.`);
    }

    return this.prisma.ledger.create({
      data: {
        tenantId,
        code,
        name: input.name.trim() || code,
        groupId: group.id,
        nature: group.nature,
        openingBalance: input.openingBalance ?? 0,
      },
    });
  }

  /**
   * Renames a ledger, or moves it to another group.
   *
   * `code` is deliberately not editable. It is what the posting map and every
   * existing journal line name, so changing it would orphan history -- the
   * rename a user actually wants is of `name`, which is the only thing they
   * see. A reserved ledger may be renamed but not moved, because the engine
   * depends on its nature.
   */
  async updateLedger(
    tenantId: string,
    id: string,
    input: { name?: string; groupCode?: string; isActive?: boolean },
  ) {
    const ledger = await this.prisma.ledger.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
    if (!ledger) throw new BadRequestException('Ledger not found.');

    const data: any = {};

    if (input.name !== undefined) data.name = input.name.trim() || ledger.name;
    if (input.isActive !== undefined) data.isActive = Boolean(input.isActive);

    if (input.groupCode !== undefined && input.groupCode !== '') {
      if (ledger.isReserved) {
        throw new BadRequestException(
          `${ledger.name} is used by the posting engine and cannot be moved to another group. It can be renamed.`,
        );
      }
      const group = await this.prisma.ledgerGroup.findFirst({
        where: { tenantId, code: input.groupCode },
      });
      if (!group) throw new BadRequestException(`No group "${input.groupCode}".`);
      data.groupId = group.id;
      // The cached nature follows the group, always.
      data.nature = group.nature;
    }

    return this.prisma.ledger.update({ where: { id: ledger.id }, data });
  }

  /**
   * The engine's in-memory `Ledger[]`, built from the tenant's rows.
   *
   * This is what hands the database-backed chart to the pure statement
   * functions in `billing-engine/statements.ts`, so the statements have one
   * implementation rather than a tested one and a SQL one.
   */
  async engineLedgers(
    tenantId: string,
    tx: any = this.prisma,
  ): Promise<EngineLedger[]> {
    const rows = await tx.ledger.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
      select: {
        code: true,
        name: true,
        nature: true,
        isPartyLedger: true,
        isReserved: true,
        group: { select: { code: true } },
      },
    });

    return rows.map((r: any) => ({
      code: r.code,
      name: r.name,
      group: r.group.code,
      nature: r.nature as LedgerNature,
      isPartyLedger: r.isPartyLedger,
      reserved: r.isReserved,
      // Opening balances are posted as an OPENING_BALANCE voucher, so they are
      // already in the journal lines the statements read. Carrying them here
      // too would double-count every one of them.
      openingBalance: undefined,
    }));
  }
}
