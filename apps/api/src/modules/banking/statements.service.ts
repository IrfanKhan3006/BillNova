import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { parseStatementCsv } from '@billnova/billing-engine';

import { PrismaService } from '../../database/prisma.service';

/**
 * Importing and reconciling a bank statement.
 *
 * THE RULE THIS WHOLE FILE IS BUILT AROUND: IMPORTING POSTS NOTHING
 * A statement line is the bank's account of what happened. It is evidence, not
 * an instruction. So an import writes `bank_statement_lines` and never touches
 * the journal. Matching a line to an entry the books already have writes a
 * link and, again, no journal row -- because the entry was already posted when
 * the payment was recorded, and posting it a second time is double counting
 * dressed up as reconciliation.
 *
 * The only thing reconciliation adds is knowledge: which of our entries the
 * bank agrees with, and which of the bank's lines we have no entry for. The
 * second list is the valuable one -- it is the bank charges nobody booked, the
 * standing order nobody remembered, and the customer payment that arrived
 * without telling anyone.
 */

/** How close two dates may be and still be the same transaction. */
const DATE_WINDOW_DAYS = 5;

@Injectable()
export class StatementsService {
  constructor(private prisma: PrismaService) {}

  /**
   * Imports a CSV.
   *
   * Idempotent by fingerprint: re-importing a file, or a later file whose
   * period overlaps, adds only the rows not already held. That is enforced by
   * a unique index rather than by the check below, so two concurrent submits
   * of the same file cannot both pass.
   */
  async import(
    tenantId: string,
    bankAccountId: string,
    csv: string,
  ) {
    const account = await this.prisma.bankAccount.findFirst({
      where: { id: bankAccountId, tenantId, deletedAt: null },
      select: { id: true, name: true },
    });
    if (!account) throw new NotFoundException('That bank account does not exist.');

    if (!csv || !csv.trim()) {
      throw new BadRequestException('The statement file is empty.');
    }

    const parsed = parseStatementCsv(csv);

    if (parsed.rows.length === 0) {
      throw new BadRequestException(
        parsed.problems[0]?.reason ??
          'No transactions could be read from that file.',
      );
    }

    const importBatchId = randomUUID();

    // Which of these we already hold. Reported as "already imported" rather
    // than hidden, because a file that adds nothing is usually a sign the
    // person picked the wrong month, and silence looks like success.
    const existing = await this.prisma.bankStatementLine.findMany({
      where: {
        bankAccountId,
        fingerprint: { in: parsed.rows.map((r) => r.fingerprint) },
      },
      select: { fingerprint: true },
    });
    const held = new Set(existing.map((e) => e.fingerprint));

    // Two identical transactions can genuinely occur on the same day -- two
    // ₹500 cash withdrawals with no reference will fingerprint the same. The
    // unique index would refuse the second, so duplicates *within the file*
    // are reported rather than being silently dropped as "already imported".
    const seen = new Set<string>();
    const fresh: typeof parsed.rows = [];
    const duplicatesInFile: string[] = [];

    for (const row of parsed.rows) {
      if (held.has(row.fingerprint)) continue;
      if (seen.has(row.fingerprint)) {
        duplicatesInFile.push(row.raw);
        continue;
      }
      seen.add(row.fingerprint);
      fresh.push(row);
    }

    if (fresh.length > 0) {
      await this.prisma.bankStatementLine.createMany({
        data: fresh.map((r) => ({
          tenantId,
          bankAccountId,
          date: r.date,
          description: r.description,
          reference: r.reference,
          amount: r.amount,
          balance: r.balance,
          raw: r.raw,
          fingerprint: r.fingerprint,
          importBatchId,
        })),
        skipDuplicates: true,
      });
    }

    return {
      importBatchId,
      account: account.name,
      read: parsed.rows.length,
      imported: fresh.length,
      alreadyHeld: parsed.rows.length - fresh.length - duplicatesInFile.length,
      columns: parsed.columns,
      // Never summarised away. A row the import could not read is the one most
      // likely to be the transaction the reconciliation is missing.
      problems: parsed.problems,
      duplicatesInFile,
    };
  }

  async lines(
    tenantId: string,
    bankAccountId: string,
    opts: { status?: string; from?: string; to?: string } = {},
  ) {
    const where: any = { tenantId, bankAccountId };
    if (opts.status) where.status = opts.status.toUpperCase();
    if (opts.from || opts.to) {
      where.date = {};
      if (opts.from) where.date.gte = new Date(opts.from);
      if (opts.to) {
        const to = new Date(opts.to);
        to.setHours(23, 59, 59, 999);
        where.date.lte = to;
      }
    }

    return this.prisma.bankStatementLine.findMany({
      where,
      orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
    });
  }

  /**
   * What the books and the bank each say, and the gap between them.
   *
   * The two figures are different questions. The book balance is every entry
   * we have posted to this account's ledger. The statement balance is every
   * line the bank has sent us. A difference is not an error -- a cheque issued
   * and not yet presented makes them differ correctly -- so this reports the
   * gap and what is unmatched on each side rather than calling it a problem.
   */
  async summary(tenantId: string, bankAccountId: string) {
    const account = await this.prisma.bankAccount.findFirst({
      where: { id: bankAccountId, tenantId, deletedAt: null },
      select: { id: true, name: true, ledgerId: true, accountType: true },
    });
    if (!account) throw new NotFoundException('That bank account does not exist.');

    const [booked, byStatus, latest] = await Promise.all([
      this.prisma.journalLine.aggregate({
        where: { tenantId, ledgerId: account.ledgerId },
        _sum: { debit: true, credit: true },
      }),
      this.prisma.bankStatementLine.groupBy({
        by: ['status'],
        where: { tenantId, bankAccountId },
        _count: { _all: true },
        _sum: { amount: true },
      }),
      // The bank's own closing balance, from the most recent line that
      // carried one.
      this.prisma.bankStatementLine.findFirst({
        where: { tenantId, bankAccountId, balance: { not: null } },
        orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
        select: { date: true, balance: true },
      }),
    ]);

    const bookBalance = Number(
      (
        Number(booked._sum.debit ?? 0) - Number(booked._sum.credit ?? 0)
      ).toFixed(2),
    );

    // WHY THE COMPARISON IS AGAINST THE BANK'S CLOSING BALANCE AND NOT A SUM
    // OF THE IMPORTED LINES
    //
    // The first version of this summed `amount` over the imported lines and
    // called the result the statement balance. That is only the true balance
    // if every line the account has ever had was imported -- and on dev it
    // produced a "difference" of 55,000 between a book balance of 51,000 and a
    // statement sum of -4,000, because the books held an opening balance that
    // the imported period did not.
    //
    // A difference that large and that wrong is worse than no difference at
    // all: it is the number a person would chase for an afternoon. So the
    // comparison uses the closing balance the bank itself printed, which is
    // directly comparable to a book balance by construction, and when no line
    // carried one this reports that it cannot compare rather than inventing a
    // figure.
    const statementBalance =
      latest?.balance !== null && latest?.balance !== undefined
        ? Number(latest.balance)
        : null;

    const unreconciled = byStatus.find((u) => u.status === 'UNMATCHED');

    return {
      account: account.name,
      accountType: account.accountType,
      bookBalance,
      statementBalance,
      statementBalanceAsAt: latest?.date ?? null,
      // Signed deliberately: a reader needs to know which way round it is.
      difference:
        statementBalance === null
          ? null
          : Number((bookBalance - statementBalance).toFixed(2)),
      comparable: statementBalance !== null,
      ...(statementBalance === null
        ? {
            whyNotComparable:
              'No imported line carried a running balance, so the bank’s own ' +
              'closing figure is not known. Import a statement that includes a ' +
              'balance column, or compare the unmatched lists instead.',
          }
        : {}),
      /**
       * What the difference is made of, as far as this can tell: the lines the
       * bank has sent that we have not matched to an entry. It is the first
       * thing to look at, and often the whole answer.
       */
      unmatched: {
        count: unreconciled?._count._all ?? 0,
        amount: Number((Number(unreconciled?._sum.amount ?? 0)).toFixed(2)),
      },
      byStatus: Object.fromEntries(
        byStatus.map((u) => [
          u.status,
          {
            count: u._count._all,
            amount: Number(Number(u._sum.amount ?? 0).toFixed(2)),
          },
        ]),
      ),
      note:
        'A difference is not necessarily an error. A cheque issued but not yet ' +
        'presented, or a deposit not yet cleared, makes the two differ ' +
        'correctly. The unmatched lines are what to look at first.',
    };
  }

  /**
   * Candidate entries for a statement line.
   *
   * Suggests, never decides. Each candidate carries why it was suggested, so
   * the person is confirming a judgement rather than trusting a number -- and
   * an exact amount match on the wrong date is shown as exactly that.
   */
  async suggestions(tenantId: string, lineId: string) {
    const line = await this.prisma.bankStatementLine.findFirst({
      where: { id: lineId, tenantId },
    });
    if (!line) throw new NotFoundException('That statement line does not exist.');

    const account = await this.prisma.bankAccount.findFirst({
      where: { id: line.bankAccountId, tenantId },
      select: { ledgerId: true },
    });
    if (!account) throw new NotFoundException('That bank account does not exist.');

    const amount = Number(line.amount);
    const from = new Date(line.date);
    from.setDate(from.getDate() - DATE_WINDOW_DAYS);
    const to = new Date(line.date);
    to.setDate(to.getDate() + DATE_WINDOW_DAYS);

    // Money into the account is a debit on our ledger, and out is a credit.
    // The sign was already converted to our point of view at parse time, so
    // this is the only place it is read, and it is read once.
    const candidates = await this.prisma.journalLine.findMany({
      where: {
        tenantId,
        ledgerId: account.ledgerId,
        date: { gte: from, lte: to },
        ...(amount > 0
          ? { debit: { gt: 0 } }
          : { credit: { gt: 0 } }),
      },
      include: {
        entry: {
          select: {
            id: true,
            sourceType: true,
            sourceId: true,
            voucher: { select: { number: true, type: true, narration: true } },
          },
        },
      },
      take: 50,
    });

    // Entries already claimed by another statement line must not be offered
    // twice: two bank lines matching one entry is how a reconciliation
    // "balances" while hiding a missing transaction.
    const claimed = new Set(
      (
        await this.prisma.bankStatementLine.findMany({
          where: {
            tenantId,
            bankAccountId: line.bankAccountId,
            status: 'MATCHED',
            matchedEntryId: { not: null },
            id: { not: line.id },
          },
          select: { matchedEntryId: true },
        })
      ).map((l) => l.matchedEntryId),
    );

    const target = Math.abs(amount);

    return candidates
      .filter((c) => !claimed.has(c.entry.id))
      .map((c) => {
        const value = Number(c.debit) > 0 ? Number(c.debit) : Number(c.credit);
        const sameAmount = Math.abs(value - target) < 0.005;
        const sameDay =
          c.date.toISOString().slice(0, 10) ===
          line.date.toISOString().slice(0, 10);
        const refMatch = Boolean(
          line.reference &&
            c.entry.voucher?.number
              ?.toUpperCase()
              .includes(line.reference.toUpperCase()),
        );

        const why: string[] = [];
        if (sameAmount) why.push('same amount');
        else why.push(`differs by ${(value - target).toFixed(2)}`);
        if (sameDay) why.push('same date');
        else why.push('within a few days');
        if (refMatch) why.push('reference matches');

        return {
          entryId: c.entry.id,
          voucherNumber: c.entry.voucher?.number ?? null,
          voucherType: c.entry.voucher?.type ?? null,
          narration: c.entry.voucher?.narration ?? null,
          sourceType: c.entry.sourceType,
          sourceId: c.entry.sourceId,
          date: c.date,
          amount: value,
          // A crude score, and deliberately crude: it orders the list and is
          // not allowed to decide anything.
          confidence:
            (sameAmount ? 2 : 0) + (sameDay ? 1 : 0) + (refMatch ? 1 : 0),
          why,
        };
      })
      .sort((a, b) => b.confidence - a.confidence);
  }

  /** Links a statement line to an entry. Writes no journal row -- see the top. */
  async match(
    tenantId: string,
    lineId: string,
    entryId: string,
    userId: string | null,
  ) {
    const line = await this.prisma.bankStatementLine.findFirst({
      where: { id: lineId, tenantId },
    });
    if (!line) throw new NotFoundException('That statement line does not exist.');

    const entry = await this.prisma.journalEntry.findFirst({
      where: { id: entryId, tenantId },
      select: { id: true },
    });
    if (!entry) throw new NotFoundException('That journal entry does not exist.');

    const alreadyClaimed = await this.prisma.bankStatementLine.findFirst({
      where: {
        tenantId,
        matchedEntryId: entryId,
        status: 'MATCHED',
        id: { not: lineId },
      },
      select: { id: true, date: true, amount: true },
    });
    if (alreadyClaimed) {
      throw new BadRequestException(
        'Another statement line is already matched to that entry. Two bank ' +
          'lines against one entry is how a reconciliation appears to balance ' +
          'while a real transaction is missing from the books.',
      );
    }

    return this.prisma.bankStatementLine.update({
      where: { id: lineId },
      data: {
        status: 'MATCHED',
        matchedEntryId: entryId,
        matchedAt: new Date(),
        matchedById: userId,
      },
    });
  }

  async unmatch(tenantId: string, lineId: string) {
    const line = await this.prisma.bankStatementLine.findFirst({
      where: { id: lineId, tenantId },
      select: { id: true },
    });
    if (!line) throw new NotFoundException('That statement line does not exist.');

    return this.prisma.bankStatementLine.update({
      where: { id: lineId },
      data: {
        status: 'UNMATCHED',
        matchedEntryId: null,
        matchedAt: null,
        matchedById: null,
      },
    });
  }

  /**
   * Sets a line aside.
   *
   * For the bank's own charges and interest that the tenant has chosen not to
   * book. Without it those lines sit unmatched forever and the list stops
   * being read, which costs more than the lines themselves.
   */
  async ignore(tenantId: string, lineId: string, ignored: boolean) {
    const line = await this.prisma.bankStatementLine.findFirst({
      where: { id: lineId, tenantId },
      select: { id: true, status: true },
    });
    if (!line) throw new NotFoundException('That statement line does not exist.');

    if (line.status === 'MATCHED' && ignored) {
      throw new BadRequestException(
        'That line is matched to an entry. Unmatch it first, so the entry is ' +
          'released rather than quietly orphaned.',
      );
    }

    return this.prisma.bankStatementLine.update({
      where: { id: lineId },
      data: { status: ignored ? 'IGNORED' : 'UNMATCHED' },
    });
  }

  /**
   * Undoes one import.
   *
   * Only lines still unmatched are removed. A matched line represents a
   * judgement someone made, and deleting it because the file it arrived in was
   * re-imported would throw that away silently.
   */
  async undoImport(tenantId: string, importBatchId: string) {
    const matched = await this.prisma.bankStatementLine.count({
      where: { tenantId, importBatchId, status: 'MATCHED' },
    });

    const { count } = await this.prisma.bankStatementLine.deleteMany({
      where: { tenantId, importBatchId, status: { not: 'MATCHED' } },
    });

    return {
      removed: count,
      keptBecauseMatched: matched,
      ...(matched > 0
        ? {
            note:
              `${matched} line(s) were left in place because they are matched ` +
              `to entries. Unmatch them first if they really should go.`,
          }
        : {}),
    };
  }
}
