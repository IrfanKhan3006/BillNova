import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import {
  type DocumentType,
  type EntrySourceType,
  type JournalEntry,
  type PostingDocument,
  UnbalancedEntryError,
  isZero,
  postDocument,
  reverseEntry,
  toAmount,
  toFixedString,
} from '@billnova/billing-engine';

import { PrismaService } from '../../database/prisma.service';
import { ChartOfAccountsService } from './chart-of-accounts.service';

/**
 * The only thing in this codebase that writes a journal row.
 *
 * Section 4 of the roadmap requires one entry point and no module writing a
 * journal row directly. That is enforced here by construction rather than by
 * convention: `tx.journalLine.create` appears in this file and nowhere else,
 * and the lines it writes come from `postDocument`, which cannot return an
 * unbalanced entry. So "every journal entry in the database balances" is not a
 * property anyone has to maintain -- there is no code path that could write
 * one that does not.
 *
 * Three properties, each load-bearing:
 *
 *   Balanced or rejected.  The engine throws rather than returning an
 *   unbalanced entry, and every call here happens inside the caller's
 *   `$transaction`, so the document and its journal commit together or neither
 *   does. A bill that cannot be accounted for is not saved.
 *
 *   Idempotent.  Unique on `(tenantId, sourceType, sourceId, revision)`,
 *   enforced by the database. Re-posting the same document at the same
 *   revision is refused by Postgres, not caught by a flag someone forgot to
 *   set. A document that changes posts a new revision and the old one is
 *   reversed.
 *
 *   Append-only.  Nothing updates or deletes an entry or a line. A correction
 *   is a mirror-image entry that stays in the books, which is what makes a
 *   closed period mean something (F4) and what an auditor expects.
 *
 * Posting is NOT gated on `Tenant.accountingEnabled`. Every tenant's documents
 * post from the day this ships, so the ledger is complete and the backfill is
 * real; the flag only decides who can see a statement. A ledger that only some
 * tenants had would make every later migration a special case.
 */

export interface PostResult {
  entryId: string;
  voucherId: string;
  revision: number;
  /** False when an entry for this document and revision already existed. */
  created: boolean;
}

@Injectable()
export class PostingService {
  private readonly log = new Logger(PostingService.name);

  constructor(
    private prisma: PrismaService,
    private chart: ChartOfAccountsService,
  ) {}

  /**
   * Posts a document, inside the caller's transaction.
   *
   * `tx` is required, not optional. A journal entry that committed separately
   * from the document that caused it is the one failure mode this design
   * exists to prevent, so there is no convenience overload that would allow
   * it.
   */
  async postDocument(
    tx: any,
    args: {
      tenantId: string;
      doc: PostingDocument;
      createdById?: string | null;
      /** Document number for the voucher. Defaults to `doc.number`. */
      voucherNumber?: string;
    },
  ): Promise<PostResult> {
    const { tenantId, doc, createdById } = args;

    await this.chart.ensureSeeded(tenantId, tx);

    const [map, ledgers] = await Promise.all([
      this.chart.postingMap(tenantId, tx),
      this.chart.ledgersByCode(tenantId, tx),
    ]);

    // Throws InconsistentTotalsError or UnbalancedEntryError. Deliberately not
    // caught: a document whose own totals do not add up must not be saved, and
    // the message names the document and the difference.
    const entry = postDocument(doc, { map });

    return this.persist(tx, {
      tenantId,
      entry,
      ledgers,
      createdById,
      voucherNumber: args.voucherNumber ?? doc.number,
      isManual: false,
    });
  }

  /**
   * Writes an entry the engine has already built and balanced.
   *
   * Shared by the document path above, the manual-voucher path and the
   * opening-balance path, so all three go through the same ledger resolution,
   * the same party check and the same idempotency guarantee.
   */
  async persist(
    tx: any,
    args: {
      tenantId: string;
      entry: JournalEntry;
      ledgers: Map<string, { id: string; code: string; isPartyLedger: boolean }>;
      createdById?: string | null;
      voucherNumber?: string;
      isManual?: boolean;
      isReversal?: boolean;
    },
  ): Promise<PostResult> {
    const { tenantId, entry, ledgers, createdById } = args;

    // Re-check here rather than trusting the caller. `persist` is reachable
    // from three paths and this is the system's one invariant.
    if (!entry.totalDebit.equals(entry.totalCredit)) {
      throw new UnbalancedEntryError(
        entry.sourceType,
        entry.sourceId,
        entry.totalDebit,
        entry.totalCredit,
        entry.lines,
      );
    }

    for (const line of entry.lines) {
      const ledger = ledgers.get(line.ledger);
      if (!ledger) {
        throw new BadRequestException(
          `Cannot post ${entry.sourceType} ${entry.sourceId}: ` +
            `this business has no ledger "${line.ledger}" in its chart of accounts.`,
        );
      }

      // A debtor or creditor line with no party would be a balance nobody owes
      // and nobody is owed, invisible in ageing and impossible to chase. The
      // control-ledger design makes `partyId` the only record of who, so it is
      // required rather than merely expected.
      if (ledger.isPartyLedger && !line.partyId) {
        throw new BadRequestException(
          `Cannot post ${entry.sourceType} ${entry.sourceId}: ` +
            `a line on ${ledger.code} has no customer or supplier against it.`,
        );
      }

      if (isZero(line.debit) && isZero(line.credit)) {
        throw new BadRequestException(
          `Cannot post ${entry.sourceType} ${entry.sourceId}: ` +
            `a line on ${ledger.code} has neither a debit nor a credit.`,
        );
      }
      if (!isZero(line.debit) && !isZero(line.credit)) {
        throw new BadRequestException(
          `Cannot post ${entry.sourceType} ${entry.sourceId}: ` +
            `a line on ${ledger.code} has both a debit and a credit.`,
        );
      }
    }

    const voucherNumber = args.voucherNumber ?? entry.voucher.number;

    // The voucher is upserted, not created: a re-post of a changed document
    // keeps the same voucher -- it is the same bill -- and gains a second
    // entry under it. Creating a new voucher would put the same invoice number
    // in the Day Book twice.
    const voucher = await tx.voucher.upsert({
      where: {
        tenantId_type_number: {
          tenantId,
          type: entry.voucher.type,
          number: voucherNumber,
        },
      },
      create: {
        tenantId,
        type: entry.voucher.type,
        number: voucherNumber,
        date: entry.voucher.date,
        narration: entry.voucher.narration ?? null,
        isManual: Boolean(args.isManual),
        createdById: createdById ?? null,
      },
      update: {
        date: entry.voucher.date,
        narration: entry.voucher.narration ?? null,
      },
      select: { id: true },
    });

    // ── Idempotency, in two layers ──────────────────────────────────────
    //
    // The read below is the ordinary path: a document re-posted at the same
    // revision -- a retried request, a double-clicked save -- finds its entry
    // and returns it untouched, so nothing is double-counted.
    //
    // The unique index on (tenantId, sourceType, sourceId, revision) is the
    // backstop for the race the read cannot close: two concurrent posts can
    // both miss, and then one insert wins and the other raises.
    //
    // That raise is deliberately NOT caught and converted into a success.
    // Postgres aborts the whole transaction on a constraint violation --
    // "current transaction is aborted, commands ignored until end of
    // transaction block" -- so a recovery query issued after the failure
    // cannot run. An earlier version of this method tried exactly that and
    // the integration test caught it. Letting it propagate rolls the caller's
    // transaction back, which is the correct outcome: the document and its
    // entry fail together, and the retry that follows takes the read path
    // above and succeeds.
    const already = await tx.journalEntry.findFirst({
      where: {
        tenantId,
        sourceType: entry.sourceType,
        sourceId: entry.sourceId,
        revision: entry.revision,
      },
      select: { id: true, voucherId: true, revision: true },
    });

    if (already) {
      return {
        entryId: already.id,
        voucherId: already.voucherId,
        revision: already.revision,
        created: false,
      };
    }

    const created = await tx.journalEntry.create({
      data: {
        tenantId,
        voucherId: voucher.id,
        sourceType: entry.sourceType,
        sourceId: entry.sourceId,
        revision: entry.revision,
        date: entry.voucher.date,
        totalDebit: entry.totalDebit,
        totalCredit: entry.totalCredit,
        isReversal: Boolean(args.isReversal),
        createdById: createdById ?? null,
      },
      select: { id: true, revision: true },
    });

    await tx.journalLine.createMany({
      data: entry.lines.map((line, i) => ({
        tenantId,
        entryId: created.id,
        ledgerId: ledgers.get(line.ledger)!.id,
        ledgerCode: line.ledger,
        debit: line.debit,
        credit: line.credit,
        partyId: line.partyId ?? null,
        costCentre: line.costCentre ?? null,
        narration: line.narration ?? null,
        sortOrder: i,
        date: entry.voucher.date,
      })),
    });

    return {
      entryId: created.id,
      voucherId: voucher.id,
      revision: created.revision,
      created: true,
    };
  }

  /**
   * Re-posts a document that has changed.
   *
   * Reverses the live entry and posts the next revision, both inside the
   * caller's transaction. The original entry and its reversal stay in the
   * books: a Day Book shows the bill, the correction and the new figure, which
   * is what an auditor needs and what a period close requires.
   *
   * The reversal is dated to the *new* document's date rather than the old
   * one's. If the old date is in a closed period, back-dating the correction
   * into it would move a closed period's figures, which is the thing F4
   * exists to prevent -- the period lock on the document write path has
   * already refused that case, so by the time this runs the new date is known
   * to be open.
   */
  async repostDocument(
    tx: any,
    args: {
      tenantId: string;
      doc: PostingDocument;
      createdById?: string | null;
    },
  ): Promise<
    PostResult & { reversedEntryId: string | null; unchanged?: boolean }
  > {
    const { tenantId, doc, createdById } = args;

    const live = await this.liveEntry(tx, tenantId, doc.sourceType, doc.sourceId);

    if (!live) {
      const posted = await this.postDocument(tx, args);
      return { ...posted, reversedEntryId: null };
    }

    const ledgers = await this.chart.ledgersByCode(tenantId, tx);

    // The reversal is built from what was actually stored, not from the
    // document as it is now. Re-deriving it from the current document would
    // reverse figures that were never posted, and the pair would not net to
    // zero.
    const storedEntry = await this.readEntry(tx, live.id);

    // Most edits do not touch a figure the ledger cares about -- a note, a
    // due date, a status nudge. Reposting those anyway would put a reversal
    // and an identical re-posting into the Day Book on every save, which is
    // correct arithmetic and unreadable history. So the new entry is built
    // first and compared with what is already stored, line for line.
    //
    // Comparing the lines rather than the totals is the point: a document can
    // keep the same grand total while the tax moves between CGST+SGST and
    // IGST, and that is a change the ledger must record.
    const map = await this.chart.postingMap(tenantId, tx);
    const candidate = postDocument(
      { ...doc, revision: live.revision },
      { map },
    );

    if (this.sameEntry(storedEntry, candidate)) {
      return {
        entryId: live.id,
        voucherId: (await tx.journalEntry.findUnique({
          where: { id: live.id },
          select: { voucherId: true },
        }))!.voucherId,
        revision: live.revision,
        created: false,
        reversedEntryId: null,
        unchanged: true,
      };
    }
    const reversal = reverseEntry(storedEntry, {
      number: `${storedEntry.voucher.number}/R${storedEntry.revision}`,
      date: doc.date,
      narration: `Reversal of ${storedEntry.voucher.type} ${storedEntry.voucher.number} revision ${storedEntry.revision}`,
    });

    const reversalResult = await this.persist(tx, {
      tenantId,
      entry: { ...reversal, revision: storedEntry.revision, sourceId: `${doc.sourceId}:reversal:${storedEntry.revision}` },
      ledgers,
      createdById,
      voucherNumber: reversal.voucher.number,
      isReversal: true,
    });

    await tx.journalEntry.update({
      where: { id: live.id },
      data: {
        supersededById: reversalResult.entryId,
        supersededAt: new Date(),
      },
    });

    const posted = await this.postDocument(tx, {
      tenantId,
      doc: { ...doc, revision: live.revision + 1 },
      createdById,
    });

    return { ...posted, reversedEntryId: live.id };
  }

  /**
   * Reverses a document's live entry without posting a replacement, for a
   * cancellation or a delete.
   */
  async reverseDocument(
    tx: any,
    args: {
      tenantId: string;
      sourceType: EntrySourceType;
      sourceId: string;
      date: Date;
      createdById?: string | null;
      narration?: string;
    },
  ): Promise<{ reversedEntryId: string; reversalEntryId: string } | null> {
    const { tenantId, sourceType, sourceId, date, createdById } = args;

    const live = await this.liveEntry(tx, tenantId, sourceType, sourceId);
    if (!live) return null;

    const stored = await this.readEntry(tx, live.id);
    const ledgers = await this.chart.ledgersByCode(tenantId, tx);

    // The reversal inherits `isManual` from the voucher it reverses. Without
    // this, reversing a hand-raised voucher produced a reversal flagged as
    // document-sourced, so a Day Book filtered to manual vouchers showed the
    // original and hid its correction.
    const original = await tx.journalEntry.findUnique({
      where: { id: live.id },
      select: { voucher: { select: { isManual: true } } },
    });

    const reversal = reverseEntry(stored, {
      number: `${stored.voucher.number}/R${stored.revision}`,
      date,
      narration:
        args.narration ??
        `Reversal of ${stored.voucher.type} ${stored.voucher.number}`,
    });

    const result = await this.persist(tx, {
      tenantId,
      entry: {
        ...reversal,
        revision: stored.revision,
        sourceId: `${sourceId}:reversal:${stored.revision}`,
      },
      ledgers,
      createdById,
      voucherNumber: reversal.voucher.number,
      isManual: Boolean(original?.voucher.isManual),
      isReversal: true,
    });

    await tx.journalEntry.update({
      where: { id: live.id },
      data: { supersededById: result.entryId, supersededAt: new Date() },
    });

    return { reversedEntryId: live.id, reversalEntryId: result.entryId };
  }

  /**
   * The current, un-superseded entry for a document.
   *
   * "Live" means not yet reversed. A document with three revisions has two
   * superseded entries and one live one; the statements read all of them,
   * because a reversal and its original net to nothing, but a re-post has to
   * know which one it is replacing.
   */
  async liveEntry(
    tx: any,
    tenantId: string,
    sourceType: EntrySourceType,
    sourceId: string,
  ): Promise<{ id: string; revision: number } | null> {
    return tx.journalEntry.findFirst({
      where: {
        tenantId,
        sourceType,
        sourceId,
        supersededById: null,
        isReversal: false,
      },
      orderBy: { revision: 'desc' },
      select: { id: true, revision: true },
    });
  }

  /** Whether a document has posted at all. */
  async hasPosted(
    tx: any,
    tenantId: string,
    sourceType: EntrySourceType,
    sourceId: string,
  ): Promise<boolean> {
    const count = await tx.journalEntry.count({
      where: { tenantId, sourceType, sourceId },
    });
    return count > 0;
  }

  /**
   * Whether two entries would post identically: same date, same lines, same
   * order, same amounts, same parties.
   *
   * Amounts are compared with `Decimal.equals`, never `===` or a string, so
   * `18.00` and `18` are the same figure and a stored value that came back
   * from Postgres at a different scale does not read as a change.
   */
  private sameEntry(a: JournalEntry, b: JournalEntry): boolean {
    if (a.voucher.date.getTime() !== b.voucher.date.getTime()) return false;
    if (a.voucher.type !== b.voucher.type) return false;
    if (a.lines.length !== b.lines.length) return false;

    for (let i = 0; i < a.lines.length; i += 1) {
      const x = a.lines[i];
      const y = b.lines[i];

      if (x.ledger !== y.ledger) return false;
      if (!x.debit.equals(y.debit)) return false;
      if (!x.credit.equals(y.credit)) return false;
      if ((x.partyId ?? null) !== (y.partyId ?? null)) return false;
      if ((x.costCentre ?? null) !== (y.costCentre ?? null)) return false;
    }

    return true;
  }

  /** Reads a stored entry back into the engine's in-memory shape. */
  private async readEntry(tx: any, entryId: string): Promise<JournalEntry> {
    const row = await tx.journalEntry.findUnique({
      where: { id: entryId },
      include: {
        voucher: true,
        lines: { orderBy: { sortOrder: 'asc' } },
      },
    });

    if (!row) {
      throw new BadRequestException(`Journal entry ${entryId} not found.`);
    }

    return {
      voucher: {
        type: row.voucher.type,
        number: row.voucher.number,
        date: row.voucher.date,
        narration: row.voucher.narration ?? undefined,
      },
      sourceType: row.sourceType as EntrySourceType,
      sourceId: row.sourceId,
      revision: row.revision,
      lines: row.lines.map((l: any) => ({
        ledger: l.ledgerCode,
        debit: toAmount(l.debit),
        credit: toAmount(l.credit),
        ...(l.partyId ? { partyId: l.partyId } : {}),
        ...(l.costCentre ? { costCentre: l.costCentre } : {}),
        ...(l.narration ? { narration: l.narration } : {}),
      })),
      totalDebit: toAmount(row.totalDebit),
      totalCredit: toAmount(row.totalCredit),
    };
  }

  /**
   * Posts a document without letting a posting failure break the document.
   *
   * ──────────────────────────────────────────────────────────────────────────
   * This is the one place the "balanced or rejected" rule is relaxed, and it
   * is deliberate and temporary.
   *
   * Phase 1 wires posting into document paths that 17 live tenants use every
   * day, against a chart of accounts no CA has reviewed. If a posting bug can
   * stop a shopkeeper saving a bill, the correct trade is to lose the ledger
   * entry and keep the bill -- the ledger can be rebuilt by the backfill
   * script from the documents, but a sale that was refused is a customer
   * standing at a counter.
   *
   * It applies only while `accountingEnabled` is false for the tenant, i.e.
   * while nobody is reading the statements. Once a tenant is switched on,
   * posting is strict for them and a failure refuses the document, because at
   * that point a missing entry is a wrong Trial Balance they can see.
   *
   * Every swallowed failure is logged with the document's identity so the
   * backfill can be re-run over it.
   * ──────────────────────────────────────────────────────────────────────────
   */
  async postDocumentSoftly(
    tx: any,
    args: {
      tenantId: string;
      doc: PostingDocument;
      createdById?: string | null;
      /** When true, a posting failure throws. */
      strict: boolean;
    },
  ): Promise<PostResult | null> {
    try {
      return await this.postDocument(tx, args);
    } catch (e: any) {
      if (args.strict) throw e;

      this.log.error(
        `Posting failed for ${args.doc.sourceType} ${args.doc.sourceId} ` +
          `(tenant ${args.tenantId}); the document was saved and the ledger ` +
          `entry was not. Re-run scripts/backfill-ledger.cjs for this tenant. ` +
          `Reason: ${e?.message ?? e}`,
      );
      return null;
    }
  }

  /** Whether posting should be strict for this tenant. */
  async isStrict(tx: any, tenantId: string): Promise<boolean> {
    const tenant = await tx.tenant.findUnique({
      where: { id: tenantId },
      select: { accountingEnabled: true },
    });
    return Boolean(tenant?.accountingEnabled);
  }
}
