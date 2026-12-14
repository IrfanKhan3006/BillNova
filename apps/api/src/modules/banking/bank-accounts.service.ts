import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { PrismaService } from '../../database/prisma.service';
import { ChartOfAccountsService } from '../accounting/chart-of-accounts.service';

/**
 * Bank accounts (roadmap Phase 3).
 *
 * Each account owns a ledger under Bank Accounts, one to one. That is the
 * whole design: a business with three accounts wants three lines on its
 * Balance Sheet, and the statements already report per ledger, so giving each
 * account a ledger means the Trial Balance, Balance Sheet and General Ledger
 * need to know nothing about bank accounts at all.
 *
 * WHY A BALANCE IS NEVER STORED ON THIS TABLE
 * It would be a second answer to a question the journal already answers, and
 * the two would drift the first time anything was reversed. The account's
 * balance is `sum(debit) - sum(credit)` over its ledger's lines, which is the
 * same figure the Trial Balance shows, because it is read the same way.
 */
@Injectable()
export class BankAccountsService {
  constructor(
    private prisma: PrismaService,
    private chart: ChartOfAccountsService,
  ) {}

  async list(tenantId: string) {
    const accounts = await this.prisma.bankAccount.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: [{ isDefault: 'desc' }, { name: 'asc' }],
      include: { ledger: { select: { id: true, code: true, name: true } } },
    });

    if (accounts.length === 0) return [];

    // The balance comes from the journal, not from a column. One grouped
    // query rather than one per account.
    const sums = await this.prisma.journalLine.groupBy({
      by: ['ledgerId'],
      where: {
        tenantId,
        ledgerId: { in: accounts.map((a) => a.ledgerId) },
      },
      _sum: { debit: true, credit: true },
    });

    const balanceByLedger = new Map(
      sums.map((s) => [
        s.ledgerId,
        Number(s._sum.debit ?? 0) - Number(s._sum.credit ?? 0),
      ]),
    );

    return accounts.map((a) => ({
      ...a,
      // Journal only. An opening balance reaches this figure by having been
      // posted as an OPENING_BALANCE entry, never by sitting in a column --
      // see the note above.
      balance: balanceByLedger.get(a.ledgerId) ?? 0,
    }));
  }

  async get(tenantId: string, id: string) {
    const account = await this.prisma.bankAccount.findFirst({
      where: { id, tenantId, deletedAt: null },
      include: { ledger: { select: { id: true, code: true, name: true } } },
    });
    if (!account) throw new NotFoundException('That bank account does not exist.');
    return account;
  }

  /**
   * Creates the account and its ledger together.
   *
   * The ledger is created first and in the same transaction: an account
   * without one cannot be posted to, and a ledger without an account is an
   * orphan line on the Balance Sheet that nobody can explain. Either both
   * exist or neither does.
   */
  async create(
    tenantId: string,
    userId: string | null,
    input: {
      name: string;
      bankName?: string;
      accountNumber?: string;
      ifsc?: string;
      branch?: string;
      accountType?: string;
      isDefault?: boolean;
    },
  ) {
    const name = input.name?.trim();
    if (!name) throw new BadRequestException('The account needs a name.');

    const accountType = (input.accountType ?? 'CURRENT').toUpperCase();
    if (!['SAVINGS', 'CURRENT', 'OD', 'CC'].includes(accountType)) {
      throw new BadRequestException(
        'Account type must be SAVINGS, CURRENT, OD or CC.',
      );
    }

    await this.chart.ensureSeeded(tenantId);

    const group = await this.prisma.ledgerGroup.findFirst({
      where: { tenantId, code: 'BANK_ACCOUNTS' },
      select: { id: true, nature: true },
    });
    if (!group) {
      throw new BadRequestException(
        'This chart of accounts has no Bank Accounts group.',
      );
    }

    const clash = await this.prisma.bankAccount.findFirst({
      where: { tenantId, name, deletedAt: null },
      select: { id: true },
    });
    if (clash) {
      throw new BadRequestException(`You already have an account called "${name}".`);
    }

    const code = await this.freeLedgerCode(tenantId, name);

    return this.prisma.$transaction(async (tx) => {
      const ledger = await tx.ledger.create({
        data: {
          tenantId,
          code,
          name,
          groupId: group.id,
          nature: group.nature,
          // Not reserved: the engine does not post to it by slot, and a tenant
          // may rename or regroup it like any ledger of their own.
          isReserved: false,
        },
        select: { id: true, code: true, name: true },
      });

      // Only one default. Set before the insert, so a failure cannot leave
      // the tenant with two.
      if (input.isDefault !== false) {
        await tx.bankAccount.updateMany({
          where: { tenantId, isDefault: true },
          data: { isDefault: false },
        });
      }

      return tx.bankAccount.create({
        data: {
          tenantId,
          ledgerId: ledger.id,
          name,
          ...(input.bankName ? { bankName: input.bankName.trim() } : {}),
          ...(input.accountNumber
            ? { accountNumber: input.accountNumber.trim() }
            : {}),
          ...(input.ifsc ? { ifsc: input.ifsc.trim().toUpperCase() } : {}),
          ...(input.branch ? { branch: input.branch.trim() } : {}),
          accountType,
          isDefault: input.isDefault !== false,
          createdById: userId,
        },
        include: { ledger: { select: { id: true, code: true, name: true } } },
      });
    });
  }

  async update(
    tenantId: string,
    id: string,
    input: {
      name?: string;
      bankName?: string;
      accountNumber?: string;
      ifsc?: string;
      branch?: string;
      accountType?: string;
      isDefault?: boolean;
      isActive?: boolean;
    },
  ) {
    const account = await this.get(tenantId, id);

    return this.prisma.$transaction(async (tx) => {
      if (input.isDefault === true) {
        await tx.bankAccount.updateMany({
          where: { tenantId, isDefault: true },
          data: { isDefault: false },
        });
      }

      // The ledger's name follows the account's, so the Balance Sheet does not
      // keep showing a name the tenant has changed.
      if (input.name?.trim() && input.name.trim() !== account.name) {
        await tx.ledger.update({
          where: { id: account.ledgerId },
          data: { name: input.name.trim() },
        });
      }

      return tx.bankAccount.update({
        where: { id: account.id },
        data: {
          ...(input.name?.trim() ? { name: input.name.trim() } : {}),
          ...(input.bankName !== undefined
            ? { bankName: input.bankName?.trim() || null }
            : {}),
          ...(input.accountNumber !== undefined
            ? { accountNumber: input.accountNumber?.trim() || null }
            : {}),
          ...(input.ifsc !== undefined
            ? { ifsc: input.ifsc?.trim().toUpperCase() || null }
            : {}),
          ...(input.branch !== undefined
            ? { branch: input.branch?.trim() || null }
            : {}),
          ...(input.accountType
            ? { accountType: input.accountType.toUpperCase() }
            : {}),
          ...(input.isDefault !== undefined ? { isDefault: input.isDefault } : {}),
          ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        },
        include: { ledger: { select: { id: true, code: true, name: true } } },
      });
    });
  }

  /**
   * Closes an account.
   *
   * Refused while its ledger still carries entries, and deliberately not a
   * cascade: the journal is append-only, so there is nothing to delete and a
   * closed account's history has to stay readable. Switching it off with
   * `isActive` is the way to take it out of the pickers while keeping the
   * Balance Sheet honest.
   */
  async remove(tenantId: string, id: string) {
    const account = await this.get(tenantId, id);

    const lines = await this.prisma.journalLine.count({
      where: { tenantId, ledgerId: account.ledgerId },
    });

    if (lines > 0) {
      throw new BadRequestException(
        `${account.name} has ${lines} entries against it, so it cannot be ` +
          `deleted — the journal is append-only and its history has to stay ` +
          `readable. Switch it off instead and it will leave the pickers ` +
          `while the Balance Sheet keeps showing it.`,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.bankAccount.update({
        where: { id: account.id },
        data: { deletedAt: new Date() },
      });
      await tx.ledger.update({
        where: { id: account.ledgerId },
        data: { deletedAt: new Date() },
      });
    });

    return { id: account.id, deleted: true };
  }

  /**
   * Which bank account a payment moved through, and its ledger code.
   *
   * One place, because three write paths need the same answer and three copies
   * of this rule would eventually be two rules.
   *
   * CASH IS ALWAYS NULL, WHATEVER THE CALLER SENT
   * A form that remembers the tenant's default account will happily send it
   * with a cash payment. Honouring that would put cash takings into a bank
   * ledger, and the cash box -- the one figure a shopkeeper physically counts
   * -- would stop matching. So the method wins over the account, always.
   *
   * FALLING BACK TO THE DEFAULT ACCOUNT, BUT NEVER INVENTING ONE
   * A non-cash payment with no account named uses the tenant's default, which
   * is what makes existing forms route correctly without being changed. A
   * tenant with no accounts at all gets null, which posts to the generic Bank
   * ledger exactly as it did before -- so adopting bank accounts is a choice
   * rather than something that happens to a tenant mid-quarter.
   */
  async resolveForPayment(
    tenantId: string,
    method: string | null | undefined,
    bankAccountId?: string | null,
  ): Promise<{ bankAccountId: string | null; ledgerCode: string | null }> {
    if (method === 'CASH') return { bankAccountId: null, ledgerCode: null };

    const account = bankAccountId
      ? await this.prisma.bankAccount.findFirst({
          where: { id: bankAccountId, tenantId, deletedAt: null },
          select: { id: true, isActive: true, name: true, ledger: { select: { code: true } } },
        })
      : await this.prisma.bankAccount.findFirst({
          where: { tenantId, deletedAt: null, isActive: true, isDefault: true },
          select: { id: true, isActive: true, name: true, ledger: { select: { code: true } } },
        });

    if (bankAccountId && !account) {
      throw new NotFoundException('That bank account does not exist.');
    }
    if (bankAccountId && account && !account.isActive) {
      throw new BadRequestException(
        `${account.name} is switched off, so money cannot be recorded through it.`,
      );
    }

    return account
      ? { bankAccountId: account.id, ledgerCode: account.ledger.code }
      : { bankAccountId: null, ledgerCode: null };
  }

  /** A ledger code derived from the name, with a suffix if it is taken. */
  private async freeLedgerCode(tenantId: string, name: string) {
    const base =
      'BANK_' +
      name
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 24);

    const existing = await this.prisma.ledger.findMany({
      where: { tenantId, code: { startsWith: base } },
      select: { code: true },
    });
    const taken = new Set(existing.map((l) => l.code));

    if (!taken.has(base)) return base;
    for (let i = 2; i < 100; i += 1) {
      if (!taken.has(`${base}_${i}`)) return `${base}_${i}`;
    }
    throw new BadRequestException(
      'Too many accounts with similar names — give this one a distinct name.',
    );
  }
}
