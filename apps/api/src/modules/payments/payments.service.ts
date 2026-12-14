import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import {
  atLeastZero,
  compare,
  subtract,
  sum,
} from '@billnova/billing-engine';

import { PrismaService } from '../../database/prisma.service';
import { PostingService } from '../accounting/posting.service';
import { BankAccountsService } from '../banking/bank-accounts.service';
import {
  paymentVoucherNumber,
  receiptDoc,
} from '../accounting/document-posting';
import { FiscalYearService } from '../fiscal-years/fiscal-year.service';

import { InvoicesService } from '../invoices/invoices.service';

@Injectable()
export class PaymentsService {
  constructor(
    private prisma: PrismaService,
    private invoicesService: InvoicesService,
    private fiscalYears: FiscalYearService,
    private posting: PostingService,
    private bankAccounts: BankAccountsService,
  ) {}

  async list(tenantId: string, customerId?: string) {
    const where: any = {
      tenantId,
      deletedAt: null,
    };

    if (customerId) {
      where.customerId = customerId;
    }

    return this.prisma.payment.findMany({
      where,
      include: { customer: true, invoice: true },
      orderBy: { date: 'desc' },
    });
  }

  async findByInvoice(tenantId: string, invoiceId: string) {
    return this.prisma.payment.findMany({
      where: { tenantId, invoiceId, deletedAt: null },
      orderBy: { date: 'desc' },
    });
  }

  async create(tenantId: string, data: any) {
    const {
      customerId,
      invoiceId,
      amount,
      date,
      method,
      referenceNo,
      notes,
      bankAccountId,
    } = data;

    if (amount <= 0) {
      throw new BadRequestException('The payment amount must be greater than 0.');
    }

    // A receipt moves money and changes a bill's outstanding balance, so it is
    // refused when its date falls in a closed period.
    await this.fiscalYears.assertPeriodOpen(
      tenantId,
      date ? new Date(date) : new Date(),
      'payment',
    );

    // Which account the money landed in. Resolved before the transaction: it
    // is a read, and it can refuse, and neither belongs inside a write.
    const bank = await this.bankAccounts.resolveForPayment(
      tenantId,
      method || 'CASH',
      bankAccountId,
    );
    const resolvedBankAccountId = bank.bankAccountId;

    // Verify customer
    const customer = await this.prisma.customer.findFirst({
      where: { id: customerId, tenantId, deletedAt: null },
    });
    if (!customer) {
      throw new NotFoundException('Customer not found.');
    }

    return this.prisma.$transaction(async (tx) => {
      let convertedInvoice: any = null;

      // 1. If invoiceId is provided, apply to invoice
      if (invoiceId) {
        const invoice = await tx.invoice.findFirst({
          where: { id: invoiceId, tenantId, deletedAt: null },
        });

        if (!invoice) {
          throw new NotFoundException('Invoice not found.');
        }

        const newAmountPaid = sum(invoice.amountPaid, amount);
        const newAmountDue = atLeastZero(
          subtract(invoice.totalAmount, newAmountPaid),
        );
        let newStatus: any = invoice.status;

        if (compare(newAmountDue, 0) <= 0) {
          newStatus = 'PAID';
        } else if (compare(newAmountPaid, 0) > 0) {
          newStatus = 'PARTIALLY_PAID';
        }

        await tx.invoice.update({
          where: { id: invoiceId },
          data: {
            amountPaid: newAmountPaid,
            amountDue: newAmountDue,
            status: newStatus,
          },
        });

        // If this is an Advance Bill and the remaining due amount is now 100% fulfilled,
        // automatically generate a regular new Final Tax Invoice!
        if (
          compare(newAmountDue, 0) <= 0 &&
          invoice.isAdvance &&
          !invoice.advanceConverted
        ) {
          convertedInvoice = await this.invoicesService.convertAdvanceInvoiceToFinalBill(
            tx,
            tenantId,
            invoice.id,
          );
        }
      }

      // 2. Reduce Customer Outstanding Balance
      await tx.customer.update({
        where: { id: customerId },
        data: {
          outstandingBalance: { decrement: amount },
        },
      });

      // 3. Create Payment record
      const payment = await tx.payment.create({
        data: {
          tenantId,
          customerId,
          invoiceId: invoiceId || null,
          amount,
          date: date ? new Date(date) : new Date(),
          method: method || 'CASH',
          referenceNo: referenceNo || null,
          notes: notes || null,
          bankAccountId: resolvedBankAccountId,
        },
        // The account's ledger code comes back with the row so the posting
        // document can name it. Included rather than looked up again because
        // the posting happens in this same transaction, a few lines down.
        include: {
          bankAccount: { select: { ledger: { select: { code: true } } } },
        },
      });

      // The receipt, in the books: cash or bank up, the customer's balance
      // down. The instrument follows the payment method -- CASH to the cash
      // ledger, everything else to bank, because a card, a UPI transfer and a
      // bank transfer all settle into the tenant's account.
      //
      // Posted even when the receipt is not against a particular bill: an
      // on-account payment still moved money and still reduces what the
      // customer owes.
      await this.posting.postDocumentSoftly(tx, {
        tenantId,
        doc: receiptDoc(payment, paymentVoucherNumber('RV', payment.id)),
        strict: await this.posting.isStrict(tx, tenantId),
      });

      return {
        ...payment,
        convertedInvoice: convertedInvoice
          ? {
              id: convertedInvoice.id,
              invoiceNumber: convertedInvoice.invoiceNumber,
              totalAmount: convertedInvoice.totalAmount,
            }
          : null,
      };
    });
  }
}
