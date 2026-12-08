import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  DEFAULT_PREFIXES,
  type ManualVoucherType,
  buildManualEntry,
  buildOpeningBalanceEntry,
  formatDocumentNumber,
  isManualVoucherType,
  toNumber,
} from '@billnova/billing-engine';

import { PrismaService } from '../../database/prisma.service';
import { allocateUnusedFromSeries } from '../../common/utils/number-series.util';
import { FiscalYearService } from '../fiscal-years/fiscal-year.service';
import { ChartOfAccountsService } from './chart-of-accounts.service';
import { PostingService } from './posting.service';

/**
 * Vouchers a user raises by hand: Journal, Contra, Receipt and Payment.
 *
 * Sales, Purchase, Credit Note and Debit Note are not here, and the engine
 * refuses them (`isManualVoucherType`). Those come from documents, and a
 * hand-written sales voucher would put turnover in the books that no invoice
 * backs -- which is exactly what a GSTR-1 reconciliation then cannot explain.
 *
 * The balance rule is not re-implemented here. `buildManualEntry` in the
 * engine decides what a valid voucher is, and this class numbers it, checks
 * the period, resolves the ledgers and writes it through `PostingService`.
 */

/** The four types, and the voucher-type string each produces. */
const VOUCHER_SERIES: Record<ManualVoucherType, 'JOURNAL' | 'CONTRA' | 'RECEIPT' | 'PAYMENT'> = {
  JOURNAL: 'JOURNAL',
  CONTRA: 'CONTRA',
  RECEIPT: 'RECEIPT',
  PAYMENT: 'PAYMENT',
};

export interface ManualVoucherLineDto {
  ledgerCode: string;
  side: 'DEBIT' | 'CREDIT';
  amount: number | string;
  partyId?: string;
  costCentre?: string;
  narration?: string;
}

export interface CreateVoucherDto {
  type: ManualVoucherType;
  date?: string;
  narration?: string;
  lines: ManualVoucherLineDto[];
}

@Injectable()
export class VouchersService {
  constructor(
    private prisma: PrismaService,
    private chart: ChartOfAccountsService,
    private posting: PostingService,
    private fiscalYears: FiscalYearService,
  ) {}

  async create(tenantId: string, data: CreateVoucherDto, createdById?: string) {
    if (!isManualVoucherType(data.type)) {
      throw new BadRequestException(
        `${String(data.type)} cannot be raised by hand. A sale, purchase, credit note or debit note is created from its document.`,
      );
    }

    const date = data.date ? new Date(data.date) : new Date();

    // Same guard as every document write path: a voucher dated into a closed
    // period is refused before anything is numbered.
    await this.fiscalYears.assertPeriodOpen(tenantId, date, 'voucher');

    return this.prisma.$transaction(async (tx) => {
      await this.chart.ensureSeeded(tenantId, tx);

      const ledgers = await this.chart.ledgersByCode(tenantId, tx);

      // Checked before numbering, so a typo in a ledger code does not consume
      // a voucher number.
      for (const line of data.lines ?? []) {
        if (!ledgers.has(line.ledgerCode)) {
          throw new BadRequestException(
            `No ledger "${line.ledgerCode}" in this chart of accounts.`,
          );
        }
      }

      const voucherType = VOUCHER_SERIES[data.type];
      const number = await this.allocateNumber(tx, tenantId, data.type);

      // Throws InvalidVoucherError with a message naming the line and the
      // difference. Deliberately not caught: an unbalanced voucher is the one
      // thing a user must not be able to save.
      const entry = buildManualEntry(
        {
          type: data.type,
          number,
          date,
          narration: data.narration?.trim() || undefined,
          lines: (data.lines ?? []).map((l) => ({
            ledgerCode: l.ledgerCode,
            side: l.side,
            amount: l.amount,
            partyId: l.partyId,
            costCentre: l.costCentre,
            narration: l.narration?.trim() || undefined,
          })),
        },
        // The source id is the voucher number: a manual voucher has no
        // document behind it, and the number is what makes it unique per
        // tenant, so idempotency on (sourceType, sourceId, revision) still
        // holds and a retried request cannot double-post it.
        `${voucherType}:${number}`,
      );

      const result = await this.posting.persist(tx, {
        tenantId,
        entry,
        ledgers,
        createdById,
        voucherNumber: number,
        isManual: true,
      });

      return this.readOne(tx, tenantId, result.entryId);
    });
  }

  /**
   * Reverses a manual voucher.
   *
   * There is no update and no delete. A posted voucher is corrected by
   * reversal, like everything else in the ledger, so the Day Book keeps
   * showing that it happened. Offering an edit would mean a figure a tenant
   * had already reported could change underneath them.
   */
  async reverse(
    tenantId: string,
    entryId: string,
    reversalDate?: string,
    createdById?: string,
  ) {
    const entry = await this.prisma.journalEntry.findFirst({
      where: { id: entryId, tenantId },
      include: { voucher: true },
    });

    if (!entry) throw new NotFoundException('Voucher not found.');

    // Order matters: a reversal is a reversal whatever it came from, and
    // "cannot reverse a reversal" is the accurate message for it.
    if (entry.isReversal) {
      throw new BadRequestException('A reversal cannot itself be reversed.');
    }
    if (!entry.voucher.isManual) {
      throw new BadRequestException(
        'This entry came from a document. Cancel or edit the document instead, and its entry will be reversed with it.',
      );
    }
    if (entry.supersededById) {
      throw new BadRequestException('This voucher has already been reversed.');
    }

    const date = reversalDate ? new Date(reversalDate) : new Date();

    // The reversal lands on its own date, so it has to be in an open period.
    await this.fiscalYears.assertPeriodOpen(tenantId, date, 'voucher reversal');

    return this.prisma.$transaction(async (tx) => {
      const result = await this.posting.reverseDocument(tx, {
        tenantId,
        sourceType: 'MANUAL',
        sourceId: entry.sourceId,
        date,
        createdById,
        narration: `Reversal of ${entry.voucher.type} ${entry.voucher.number}`,
      });

      if (!result) {
        throw new BadRequestException('This voucher has nothing to reverse.');
      }

      return this.readOne(tx, tenantId, result.reversalEntryId);
    });
  }

  /**
   * Seeds a tenant's opening balances as one voucher.
   *
   * Replaces rather than adds: re-running it reverses the previous opening
   * voucher first. A tenant setting up their books gets this wrong two or
   * three times, and the alternative -- a second opening voucher stacked on
   * the first -- doubles their capital without saying so.
   */
  async setOpeningBalances(
    tenantId: string,
    input: {
      date?: string;
      balances: { ledgerCode: string; amount: number | string; partyId?: string }[];
      suspenseLedgerCode?: string;
    },
    createdById?: string,
  ) {
    const date = input.date ? new Date(input.date) : new Date();
    await this.fiscalYears.assertPeriodOpen(tenantId, date, 'opening balances');

    return this.prisma.$transaction(async (tx) => {
      await this.chart.ensureSeeded(tenantId, tx);
      const ledgers = await this.chart.ledgersByCode(tenantId, tx);

      const natureByCode = new Map<string, any>();
      for (const [code, l] of ledgers) natureByCode.set(code, l.nature);

      for (const b of input.balances ?? []) {
        if (!ledgers.has(b.ledgerCode)) {
          throw new BadRequestException(
            `No ledger "${b.ledgerCode}" in this chart of accounts.`,
          );
        }
        if (ledgers.get(b.ledgerCode)!.isPartyLedger && !b.partyId) {
          throw new BadRequestException(
            `An opening balance on ${b.ledgerCode} needs a customer or supplier against it, or it cannot be chased.`,
          );
        }
      }

      const sourceId = `opening:${tenantId}`;

      // The revision is read BEFORE the reversal, not after.
      //
      // `reverseDocument` marks the live entry superseded, so a read taken
      // afterwards finds nothing and the next revision computes as 1 -- which
      // already exists. `persist` would then take its idempotency path, return
      // the original entry untouched, and post none of the new balances. The
      // tenant's opening figures would silently become zero: the old voucher
      // and its reversal, and nothing else. The integration test caught this.
      const live = await this.posting.liveEntry(
        tx,
        tenantId,
        'OPENING_BALANCE',
        sourceId,
      );

      // Reverse any previous opening voucher before posting the new one.
      await this.posting.reverseDocument(tx, {
        tenantId,
        sourceType: 'OPENING_BALANCE',
        sourceId,
        date,
        createdById,
        narration: 'Opening balances replaced',
      });

      const entry = buildOpeningBalanceEntry(
        (input.balances ?? []).map((b) => ({
          ledgerCode: b.ledgerCode,
          nature: natureByCode.get(b.ledgerCode),
          amount: b.amount,
          partyId: b.partyId,
        })),
        {
          number: `OB-${new Date(date).getUTCFullYear()}`,
          date,
          sourceId,
          suspenseLedgerCode: input.suspenseLedgerCode,
        },
      );

      const result = await this.posting.persist(tx, {
        tenantId,
        // A replacement is a new revision of the same opening voucher.
        entry: { ...entry, revision: (live?.revision ?? 0) + 1 },
        ledgers,
        createdById,
        voucherNumber: entry.voucher.number,
      });

      // The stated figure is kept on the ledger row too, so the setup screen
      // can show the tenant what they typed. The voucher stays the record.
      for (const b of input.balances ?? []) {
        await tx.ledger.updateMany({
          where: { tenantId, code: b.ledgerCode },
          data: { openingBalance: b.amount as any },
        });
      }

      return this.readOne(tx, tenantId, result.entryId);
    });
  }

  /** One entry, in the shape the UI shows a voucher. */
  private async readOne(tx: any, tenantId: string, entryId: string) {
    const e = await tx.journalEntry.findFirst({
      where: { id: entryId, tenantId },
      include: {
        voucher: true,
        lines: {
          orderBy: { sortOrder: 'asc' },
          include: { ledger: { select: { name: true, nature: true } } },
        },
      },
    });

    if (!e) throw new NotFoundException('Voucher not found.');

    return {
      id: e.id,
      date: e.date,
      voucherType: e.voucher.type,
      voucherNumber: e.voucher.number,
      narration: e.voucher.narration,
      isManual: e.voucher.isManual,
      isReversal: e.isReversal,
      superseded: e.supersededById !== null,
      revision: e.revision,
      totalDebit: toNumber(e.totalDebit),
      totalCredit: toNumber(e.totalCredit),
      lines: e.lines.map((l: any) => ({
        ledger: l.ledgerCode,
        name: l.ledger.name,
        nature: l.ledger.nature,
        debit: toNumber(l.debit),
        credit: toNumber(l.credit),
        partyId: l.partyId,
        narration: l.narration,
      })),
    };
  }

  /**
   * A voucher number from the tenant's series, falling back to a plain
   * sequence when the tenant has not been seeded.
   *
   * The fallback counts existing vouchers of the type rather than reading a
   * tenant counter, because there is no counter column for voucher types --
   * they were added to `number_series` in Phase 0 precisely so that Phase 1
   * would not need six more columns on `tenants`.
   */
  private async allocateNumber(
    tx: any,
    tenantId: string,
    type: ManualVoucherType,
  ): Promise<string> {
    const voucherType = VOUCHER_SERIES[type];

    const isTaken = async (number: string) =>
      Boolean(
        await tx.voucher.findFirst({
          where: { tenantId, type: voucherType, number },
          select: { id: true },
        }),
      );

    const allocated = await allocateUnusedFromSeries(
      tx,
      tenantId,
      type,
      isTaken,
    );

    if (allocated) return allocated.documentNumber;

    const prefix = DEFAULT_PREFIXES[type];
    let counter =
      (await tx.voucher.count({ where: { tenantId, type: voucherType } })) + 1;

    // Walk past collisions, as the legacy document numbering does. Gaps are
    // accepted: a gap is cosmetic, two vouchers sharing a number is not.
    for (let i = 0; i < 100; i += 1) {
      const candidate = formatDocumentNumber(counter, { prefix });
      if (!(await isTaken(candidate))) return candidate;
      counter += 1;
    }

    throw new BadRequestException(
      `Could not allocate a ${type} voucher number after 100 attempts.`,
    );
  }
}
