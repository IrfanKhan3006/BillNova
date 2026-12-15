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
import { CurrencyService } from '../currency/currency.service';

@Injectable()
export class PaymentsService {
  constructor(
    private prisma: PrismaService,
    private invoicesService: InvoicesService,
    private fiscalYears: FiscalYearService,
    private posting: PostingService,
    private bankAccounts: BankAccountsService,
    private currency: CurrencyService,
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
      /**
       * For a receipt against a foreign-currency bill: what the customer
       * actually remitted, in the bill's currency, and the rate on the day it
       * arrived. `amount` -- the rupees that come off the receivable -- is
       * DERIVED from these at the bill's own rate, not sent, because the two
       * would then be able to disagree and the ledger would follow whichever
       * the code happened to read.
       */
      foreignAmount,
      exchangeRate: settlementRate,
      rateSource,
    } = data;

    const isForeignReceipt =
      foreignAmount !== undefined && foreignAmount !== null;

    if (!isForeignReceipt && amount <= 0) {
      throw new BadRequestException('The payment amount must be greater than 0.');
    }
    if (isForeignReceipt && Number(foreignAmount) <= 0) {
      throw new BadRequestException(
        'The amount received must be greater than 0.',
      );
    }
    if (isForeignReceipt && !invoiceId) {
      // An exchange difference is the gap between the rate a document was
      // booked at and the rate the money came in at. An on-account receipt has
      // no document, so there is no booked rate to compare with and no honest
      // figure to post. Refused rather than guessed.
      throw new BadRequestException(
        'A receipt in a foreign currency has to be applied to a particular ' +
          'bill: the exchange difference is measured against the rate that ' +
          'bill was recorded at, and an on-account receipt has no such rate.',
      );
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

      // The exchange difference, and the rupee figure that comes off the
      // receivable. Both null for a rupee receipt, which is every receipt
      // today.
      let fx: ReturnType<CurrencyService['settle']> | null = null;
      let settledAmount = amount;

      // 1. If invoiceId is provided, apply to invoice
      if (invoiceId) {
        const invoice = await tx.invoice.findFirst({
          where: { id: invoiceId, tenantId, deletedAt: null },
        });

        if (!invoice) {
          throw new NotFoundException('Invoice not found.');
        }

        if (isForeignReceipt) {
          if (invoice.currency === 'INR') {
            throw new BadRequestException(
              `${invoice.invoiceNumber} is a rupee bill, so a receipt ` +
                'against it is in rupees. Send the amount, not a foreign ' +
                'amount and a rate.',
            );
          }

          fx = this.currency.settle({
            currency: invoice.currency,
            foreignAmount,
            // The rate the receivable is carried at. This is the whole
            // reason the column exists on the invoice.
            documentRate: invoice.exchangeRate,
            settlementRate,
            direction: 'RECEIVABLE',
          });

          // What comes off the bill: the remittance at the BILL's rate, so
          // USD 400 of a USD 1,000 bill clears exactly 40% of it however the
          // rate has moved. Clearing it at today's rate instead is how a
          // fully-paid export bill ends up showing a few hundred rupees
          // outstanding forever.
          settledAmount = Number(fx.baseSettled);
        } else if (invoice.currency !== 'INR') {
          throw new BadRequestException(
            `${invoice.invoiceNumber} is in ${invoice.currency}. Send the ` +
              'amount received in that currency and the rate on the day it ' +
              'arrived — a rupee figure alone cannot say what the exchange ' +
              'difference was.',
          );
        }

        const newAmountPaid = sum(invoice.amountPaid, settledAmount);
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
      //
      // By `settledAmount`, the bill's own rate, not by what hit the bank. The
      // customer owed rupees at the rate their bill was booked at; the
      // exchange difference is ours, not theirs, and decrementing their
      // balance by it would make a fully-settled customer show a credit.
      await tx.customer.update({
        where: { id: customerId },
        data: {
          outstandingBalance: { decrement: settledAmount },
        },
      });

      // 3. Create Payment record
      const payment = await tx.payment.create({
        data: {
          tenantId,
          customerId,
          invoiceId: invoiceId || null,
          amount: settledAmount,
          date: date ? new Date(date) : new Date(),
          method: method || 'CASH',
          referenceNo: referenceNo || null,
          notes: notes || null,
          bankAccountId: resolvedBankAccountId,
          ...(fx
            ? {
                currency: fx.currency,
                exchangeRate: fx.settlementRate,
                rateSource: this.currency.resolveDocument({
                  currency: fx.currency,
                  exchangeRate: fx.settlementRate,
                  rateSource,
                }).rateSource,
                foreignAmount: fx.foreignAmount,
                exchangeDiff: fx.exchangeDiff,
              }
            : {}),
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
      // A foreign receipt carries two more lines: the bank gets what actually
      // arrived and the difference goes to Exchange Gain or Exchange Loss, in
      // the same voucher. See the note on the PAYMENT_RECEIVED rule for why it
      // is one voucher and not two, and why the gain and the loss are separate
      // non-negative fields rather than one signed one.
      await this.posting.postDocumentSoftly(tx, {
        tenantId,
        doc: receiptDoc(payment, paymentVoucherNumber('RV', payment.id), {
          exchangeGain: fx?.exchangeGain,
          exchangeLoss: fx?.exchangeLoss,
        }),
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
