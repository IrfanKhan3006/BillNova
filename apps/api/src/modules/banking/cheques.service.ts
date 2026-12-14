import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { PostingDocument } from '@billnova/billing-engine';

import { PrismaService } from '../../database/prisma.service';
import { PostingService } from '../accounting/posting.service';
import { BankAccountsService } from './bank-accounts.service';

/**
 * The cheque lifecycle (roadmap Phase 3).
 *
 * Three rules hold this together, and every method below is one of them
 * applied:
 *
 * 1. A POST-DATED CHEQUE POSTS NOTHING. Not a provisional entry, not a
 *    memorandum line, nothing. It is a promise about the future, and the
 *    books record what has happened. It is held here and becomes real on the
 *    day it is presented.
 *
 * 2. AN INWARD CHEQUE IS NOT BANK MONEY UNTIL THE BANK SAYS SO. It posts to
 *    Cheques-in-Hand on receipt and moves to the bank account only when it
 *    clears, on the date it cleared.
 *
 * 3. NOTHING IS EVER EDITED BACKWARDS. Clearing and bouncing are their own
 *    dated entries. The original receipt is never touched, because it
 *    recorded something that genuinely happened on the day it says.
 */
@Injectable()
export class ChequesService {
  constructor(
    private prisma: PrismaService,
    private posting: PostingService,
    private accounts: BankAccountsService,
  ) {}

  /**
   * Is this cheque post-dated?
   *
   * Compared at day granularity against the start of today, because a cheque
   * dated today is presentable today whatever the clock says, and an
   * hours-based comparison would make the same cheque post-dated in the
   * morning and current in the afternoon.
   */
  private isPostDated(instrumentDate: Date): boolean {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return instrumentDate.getTime() > today.getTime();
  }

  async list(
    tenantId: string,
    filters: { status?: string; direction?: string; dueBy?: string } = {},
  ) {
    const cheques = await this.prisma.chequeInstrument.findMany({
      where: {
        tenantId,
        deletedAt: null,
        ...(filters.status ? { status: filters.status } : {}),
        ...(filters.direction ? { direction: filters.direction } : {}),
        ...(filters.dueBy
          ? { instrumentDate: { lte: new Date(filters.dueBy) } }
          : {}),
      },
      orderBy: [{ instrumentDate: 'asc' }],
      include: {
        customer: { select: { id: true, name: true } },
        vendor: { select: { id: true, name: true } },
        bankAccount: { select: { id: true, name: true } },
      },
    });

    return cheques.map((c) => ({
      ...c,
      amount: Number(c.amount),
      isPostDated: this.isPostDated(c.instrumentDate),
      /**
       * A PDC whose date has arrived. This is the single most useful thing
       * this table can tell anyone: a cheque sitting in a drawer that could
       * have been banked last Tuesday is money the business already has and
       * has not collected.
       */
      dueNow: c.status === 'PDC' && !this.isPostDated(c.instrumentDate),
    }));
  }

  /**
   * Record a cheque.
   *
   * A current cheque posts immediately. A post-dated one is held, and
   * `present()` is what turns it into a payment later.
   */
  async create(tenantId: string, data: any, userId?: string | null) {
    const direction = data.direction === 'OUTWARD' ? 'OUTWARD' : 'INWARD';
    const amount = Number(data.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException('A cheque needs an amount above zero.');
    }
    if (!data.chequeNumber?.trim()) {
      throw new BadRequestException('A cheque needs its number.');
    }
    if (!data.instrumentDate) {
      throw new BadRequestException(
        'A cheque needs the date written on it. It is what decides whether ' +
          'this is a payment or a post-dated cheque.',
      );
    }

    const instrumentDate = new Date(data.instrumentDate);
    if (Number.isNaN(instrumentDate.getTime())) {
      throw new BadRequestException('That cheque date cannot be read.');
    }

    if (direction === 'INWARD' && !data.customerId) {
      throw new BadRequestException('An inward cheque needs the customer.');
    }
    if (direction === 'OUTWARD' && !data.vendorId) {
      throw new BadRequestException('An outward cheque needs the supplier.');
    }

    // An outward cheque leaves one of our accounts, so we have to know which
    // one. An inward cheque does not need one until it is deposited.
    const resolved = await this.accounts.resolveForPayment(
      tenantId,
      'CHEQUE',
      data.bankAccountId,
    );
    if (direction === 'OUTWARD' && !resolved.bankAccountId) {
      throw new BadRequestException(
        'An outward cheque is drawn on one of your bank accounts, so it ' +
          'needs one. Add a bank account first.',
      );
    }

    const postDated = this.isPostDated(instrumentDate);

    return this.prisma.$transaction(async (tx) => {
      const cheque = await tx.chequeInstrument.create({
        data: {
          tenantId,
          direction,
          chequeNumber: String(data.chequeNumber).trim(),
          instrumentDate,
          amount,
          drawnOnBank: data.drawnOnBank?.trim() || null,
          bankAccountId: resolved.bankAccountId,
          customerId: direction === 'INWARD' ? data.customerId : null,
          vendorId: direction === 'OUTWARD' ? data.vendorId : null,
          invoiceId: data.invoiceId || null,
          purchaseInvoiceId: data.purchaseInvoiceId || null,
          notes: data.notes?.trim() || null,
          createdById: userId ?? null,
          // The status IS the decision about whether anything posts.
          status: postDated ? 'PDC' : 'PENDING',
        },
      });

      // Rule 1. A post-dated cheque is recorded and nothing else happens.
      if (postDated) return this.decorate(cheque);

      return this.decorate(await this.realise(tx, tenantId, cheque));
    });
  }

  /**
   * Present a post-dated cheque: its date has come, so it becomes a payment
   * now, dated now.
   *
   * Deliberately refuses to do this early. A PDC presented before its date
   * would be a payment the bank would bounce, and the one thing a PDC
   * register exists to prevent is banking a cheque too soon.
   */
  async present(tenantId: string, id: string) {
    const cheque = await this.find(tenantId, id);
    if (cheque.status !== 'PDC') {
      throw new BadRequestException(
        `This cheque is already ${cheque.status.toLowerCase()}, so there is ` +
          'nothing to present.',
      );
    }
    if (this.isPostDated(cheque.instrumentDate)) {
      throw new BadRequestException(
        `That cheque is dated ${cheque.instrumentDate
          .toISOString()
          .slice(0, 10)}. The bank will not honour it before then.`,
      );
    }

    return this.prisma.$transaction(async (tx) =>
      this.decorate(await this.realise(tx, tenantId, cheque)),
    );
  }

  /**
   * Turn a cheque into the payment it represents, and post it.
   *
   * Shared by `create` (a current cheque) and `present` (a PDC whose day has
   * come), because they are the same event happening at different times.
   */
  private async realise(tx: any, tenantId: string, cheque: any) {
    const strict = await this.posting.isStrict(tx, tenantId);
    const amount = Number(cheque.amount);

    if (cheque.direction === 'INWARD') {
      const payment = await tx.payment.create({
        data: {
          tenantId,
          customerId: cheque.customerId,
          invoiceId: cheque.invoiceId,
          amount,
          date: new Date(),
          method: 'CHEQUE',
          referenceNo: cheque.chequeNumber,
          // Not routed to a bank account: an inward cheque is in our hands,
          // not in an account, and `instrumentFor` sends it to
          // Cheques-in-Hand precisely because of that.
          bankAccountId: null,
          notes: cheque.notes,
        },
      });

      await tx.customer.update({
        where: { id: cheque.customerId },
        data: { outstandingBalance: { decrement: amount } },
      });

      if (cheque.invoiceId) {
        await tx.invoice.update({
          where: { id: cheque.invoiceId },
          data: { amountPaid: { increment: amount } },
        });
      }

      await this.posting.postDocumentSoftly(tx, {
        tenantId,
        doc: {
          sourceType: 'PAYMENT_RECEIVED',
          sourceId: payment.id,
          number: `CHQ-${cheque.chequeNumber}`,
          date: payment.date,
          partyId: cheque.customerId,
          settled: amount,
          instrument: 'chequesInHand',
          narration: `Cheque ${cheque.chequeNumber} received`,
        } as PostingDocument,
        strict,
      });

      return tx.chequeInstrument.update({
        where: { id: cheque.id },
        data: { status: 'PENDING', paymentId: payment.id },
      });
    }

    // OUTWARD: the money leaves the named account the day the cheque is
    // written, which is why this one needs the account's ledger code.
    const account = await tx.bankAccount.findFirst({
      where: { id: cheque.bankAccountId, tenantId },
      select: { id: true, ledger: { select: { code: true } } },
    });

    const payment = await tx.purchasePayment.create({
      data: {
        tenantId,
        vendorId: cheque.vendorId,
        purchaseInvoiceId: cheque.purchaseInvoiceId,
        amount,
        date: new Date(),
        method: 'CHEQUE',
        referenceNo: cheque.chequeNumber,
        bankAccountId: cheque.bankAccountId,
        notes: cheque.notes,
      },
    });

    await this.posting.postDocumentSoftly(tx, {
      tenantId,
      doc: {
        sourceType: 'PAYMENT_MADE',
        sourceId: payment.id,
        number: `CHQ-${cheque.chequeNumber}`,
        date: payment.date,
        partyId: cheque.vendorId,
        settled: amount,
        instrument: 'bank',
        ...(account?.ledger?.code
          ? { bankLedgerCode: account.ledger.code }
          : {}),
        narration: `Cheque ${cheque.chequeNumber} issued`,
      } as PostingDocument,
      strict,
    });

    return tx.chequeInstrument.update({
      where: { id: cheque.id },
      data: { status: 'PENDING', purchasePaymentId: payment.id },
    });
  }

  /**
   * Mark an inward cheque as handed to the bank. Posts nothing: the money has
   * not moved, it has only changed drawer. Worth recording because the gap
   * between received and deposited is the one a business can actually close.
   */
  async deposit(tenantId: string, id: string, bankAccountId?: string) {
    const cheque = await this.find(tenantId, id);
    this.mustBeInward(cheque, 'deposited');
    if (cheque.status !== 'PENDING') {
      throw new BadRequestException(
        `Only a cheque in hand can be deposited; this one is ${cheque.status.toLowerCase()}.`,
      );
    }

    const resolved = await this.accounts.resolveForPayment(
      tenantId,
      'CHEQUE',
      bankAccountId ?? cheque.bankAccountId,
    );
    if (!resolved.bankAccountId) {
      throw new BadRequestException(
        'Say which of your accounts the cheque went into.',
      );
    }

    return this.decorate(
      await this.prisma.chequeInstrument.update({
        where: { id: cheque.id },
        data: { status: 'DEPOSITED', bankAccountId: resolved.bankAccountId },
      }),
    );
  }

  /**
   * The bank has credited it. Rule 2 and rule 3: a dated contra moves the
   * money out of Cheques-in-Hand into the account, and the original receipt
   * is left exactly as it was.
   */
  async clear(tenantId: string, id: string, body: { clearedOn?: string } = {}) {
    const cheque = await this.find(tenantId, id);
    this.mustBeInward(cheque, 'cleared');
    if (cheque.status !== 'PENDING' && cheque.status !== 'DEPOSITED') {
      throw new BadRequestException(
        `A ${cheque.status.toLowerCase()} cheque cannot clear.`,
      );
    }

    const clearedOn = body.clearedOn ? new Date(body.clearedOn) : new Date();
    if (Number.isNaN(clearedOn.getTime())) {
      throw new BadRequestException('That clearing date cannot be read.');
    }
    if (clearedOn.getTime() < cheque.instrumentDate.getTime()) {
      throw new BadRequestException(
        'A cheque cannot clear before the date written on it.',
      );
    }

    const resolved = await this.accounts.resolveForPayment(
      tenantId,
      'CHEQUE',
      cheque.bankAccountId,
    );
    if (!resolved.bankAccountId) {
      throw new BadRequestException(
        'Say which account the money arrived in before marking it cleared.',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      await this.posting.postDocumentSoftly(tx, {
        tenantId,
        doc: {
          sourceType: 'CHEQUE_CLEARED',
          sourceId: cheque.id,
          number: `CHQ-${cheque.chequeNumber}-CLR`,
          // The bank's date, not today's. This is the whole reason clearing
          // is a separate entry.
          date: clearedOn,
          settled: Number(cheque.amount),
          ...(resolved.ledgerCode
            ? { bankLedgerCode: resolved.ledgerCode }
            : {}),
          narration: `Cheque ${cheque.chequeNumber} cleared`,
        } as PostingDocument,
        strict: await this.posting.isStrict(tx, tenantId),
      });

      return this.decorate(
        await tx.chequeInstrument.update({
          where: { id: cheque.id },
          data: {
            status: 'CLEARED',
            clearedOn,
            bankAccountId: resolved.bankAccountId,
          },
        }),
      );
    });
  }

  /**
   * It failed. The debt goes back on the customer and Cheques-in-Hand comes
   * back down, as its own dated entry.
   *
   * A bank charge for the bounce is not handled here on purpose: it is the
   * bank's fee, not part of what the customer owes, and it belongs in Bank
   * Charges as an expense. Netting it into this entry would quietly inflate
   * the customer's debt by the bank's fee.
   */
  async bounce(
    tenantId: string,
    id: string,
    body: { reason?: string; bouncedOn?: string } = {},
  ) {
    const cheque = await this.find(tenantId, id);
    this.mustBeInward(cheque, 'bounced');
    if (cheque.status !== 'PENDING' && cheque.status !== 'DEPOSITED') {
      throw new BadRequestException(
        `A ${cheque.status.toLowerCase()} cheque cannot bounce.`,
      );
    }

    const bouncedOn = body.bouncedOn ? new Date(body.bouncedOn) : new Date();
    if (Number.isNaN(bouncedOn.getTime())) {
      throw new BadRequestException('That date cannot be read.');
    }

    const amount = Number(cheque.amount);

    return this.prisma.$transaction(async (tx) => {
      await this.posting.postDocumentSoftly(tx, {
        tenantId,
        doc: {
          sourceType: 'CHEQUE_BOUNCED',
          sourceId: cheque.id,
          number: `CHQ-${cheque.chequeNumber}-RTN`,
          date: bouncedOn,
          partyId: cheque.customerId,
          settled: amount,
          narration: body.reason
            ? `Cheque ${cheque.chequeNumber} returned (${body.reason})`
            : `Cheque ${cheque.chequeNumber} returned`,
        } as PostingDocument,
        strict: await this.posting.isStrict(tx, tenantId),
      });

      // The customer owes it again, and the bill is unpaid again. Both
      // subsidiary figures have to follow the ledger or they drift.
      if (cheque.customerId) {
        await tx.customer.update({
          where: { id: cheque.customerId },
          data: { outstandingBalance: { increment: amount } },
        });
      }
      if (cheque.invoiceId) {
        await tx.invoice.update({
          where: { id: cheque.invoiceId },
          data: { amountPaid: { decrement: amount } },
        });
      }

      return this.decorate(
        await tx.chequeInstrument.update({
          where: { id: cheque.id },
          data: {
            status: 'BOUNCED',
            bounceReason: body.reason?.trim() || null,
          },
        }),
      );
    });
  }

  /**
   * Tear it up. Only possible while nothing has been posted -- that is, only
   * for a PDC. Once a cheque has produced a ledger entry it is cleared or
   * bounced, never cancelled, because the entry has to be answered by another
   * entry rather than made to disappear.
   */
  async cancel(tenantId: string, id: string) {
    const cheque = await this.find(tenantId, id);
    if (cheque.status !== 'PDC') {
      throw new BadRequestException(
        'Only a post-dated cheque can be cancelled, because it is the only ' +
          'one that has not touched the books yet. A cheque that has been ' +
          'presented is cleared or bounced instead.',
      );
    }

    return this.decorate(
      await this.prisma.chequeInstrument.update({
        where: { id: cheque.id },
        data: { status: 'CANCELLED' },
      }),
    );
  }

  private async find(tenantId: string, id: string) {
    const cheque = await this.prisma.chequeInstrument.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
    if (!cheque) throw new NotFoundException('That cheque does not exist.');
    return cheque;
  }

  private mustBeInward(cheque: any, verb: string) {
    if (cheque.direction !== 'INWARD') {
      throw new BadRequestException(
        `An outward cheque cannot be ${verb}: the money left your account ` +
          'when it was issued. If the payee never banked it, reverse the ' +
          'payment instead.',
      );
    }
  }

  private decorate(cheque: any) {
    return {
      ...cheque,
      amount: Number(cheque.amount),
      isPostDated: this.isPostDated(cheque.instrumentDate),
    };
  }
}
