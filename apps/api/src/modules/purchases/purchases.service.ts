import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import {
  atLeastZero,
  compare,
  isZero,
  subtract,
  sum,
} from '@billnova/billing-engine';

import {
  ComputedLine,
  computeDocumentTotals,
  generateDocumentNumber,
  loadProductMap,
  resolveDocumentGst,
} from '../../common/utils/document-number.util';
import {
  resolvePartyGst,
  resolvePartyGstPatch,
} from '../../common/utils/party-gst.util';
import { PrismaService } from '../../database/prisma.service';
import { PostingService } from '../accounting/posting.service';
import {
  paymentMadeDoc,
  paymentVoucherNumber,
  purchaseInvoiceDoc,
} from '../accounting/document-posting';
import { FiscalYearService } from '../fiscal-years/fiscal-year.service';
import { BankAccountsService } from '../banking/bank-accounts.service';
import { StockService } from '../stock/stock.service';
import { SubscriptionService } from '../subscription/subscription.service';

/**
 * Maps a computed line onto the `purchase_invoice_items` columns, which carry
 * no `description`.
 */
function toPurchaseItemData(line: ComputedLine) {
  return {
    productId: line.productId,
    name: line.name,
    qty: line.qty,
    price: line.price,
    taxRate: line.taxRate,
    taxAmount: line.taxAmount,
    discountRate: line.discountRate,
    discountAmount: line.discountAmount,
    total: line.total,
    hsnCode: line.hsnCode,

    // The GST heads. On the purchase side these are what Input Tax Credit is
    // claimed against, and GSTR-2B is reconciled with, so they have to be
    // stored per line and not blended into one `taxAmount`.
    taxableValue: line.taxableValue,
    cgstRate: line.cgstRate,
    cgstAmount: line.cgstAmount,
    sgstRate: line.sgstRate,
    sgstAmount: line.sgstAmount,
    igstRate: line.igstRate,
    igstAmount: line.igstAmount,
    cessRate: line.cessRate,
    cessAmount: line.cessAmount,
    uqc: line.uqc,

    // A purchase is where a lot is born. The batch number and expiry printed
    // on the supplier's bill are the only authority on what they are, and
    // they exist only while someone is looking at the goods.
    warehouseId: line.warehouseId,
    batchNumber: line.batchNumber,
    serialNumber: line.serialNumber,
    expiryDate: line.expiryDate,
  };
}

@Injectable()
export class PurchasesService {
  constructor(
    private prisma: PrismaService,
    private subscriptionService: SubscriptionService,
    private stock: StockService,
    private fiscalYears: FiscalYearService,
    private bankAccounts: BankAccountsService,
    private posting: PostingService,
  ) {}

  // ─── Purchase Invoices ──────────────────────────────────────────────────────

  async list(
    tenantId: string,
    vendorId?: string,
    status?: any,
    search?: string,
  ) {
    const where: any = {
      tenantId,
      deletedAt: null,
    };

    if (vendorId) {
      where.vendorId = vendorId;
    }

    if (status) {
      where.status = status;
    }

    if (search && search.trim()) {
      const q = search.trim();
      where.OR = [
        { purchaseNumber: { contains: q, mode: 'insensitive' } },
        { billNumber: { contains: q, mode: 'insensitive' } },
        { vendor: { name: { contains: q, mode: 'insensitive' } } },
      ];
    }

    return this.prisma.purchaseInvoice.findMany({
      where,
      include: {
        vendor: true,
        items: true,
      },
      orderBy: { date: 'desc' },
    });
  }

  async findOne(tenantId: string, id: string) {
    const purchase = await this.prisma.purchaseInvoice.findFirst({
      where: { id, tenantId, deletedAt: null },
      include: {
        vendor: true,
        items: {
          include: { product: true },
        },
        payments: true,
        tenant: {
          select: {
            name: true,
            gstin: true,
            address: true,
            phone: true,
            email: true,
            logoUrl: true,
          },
        },
      },
    });

    if (!purchase) {
      throw new NotFoundException('Purchase invoice not found.');
    }

    return purchase;
  }

  async create(tenantId: string, data: any, createdById?: string) {
    // 0. Enforce Pro-Level Subscription / 7-Bill Limit Gate
    await this.subscriptionService.assertCanCreateInvoice(tenantId);

    // 0b. Refuse the write outright if it is dated into a closed period.
    // Before the transaction, so a locked period costs no vendor lookup and no
    // number allocation. `date` absent means today, which is what gets stored.
    await this.fiscalYears.assertPeriodOpen(
      tenantId,
      data.date ? new Date(data.date) : new Date(),
      'purchase',
    );

    let vendorId = data.vendorId;
    const {
      vendorName,
      vendorGstin,
      vendorPhone,
      vendorAddress,
      billNumber,
      date,
      dueDate,
      notes,
      items,
      discountAmount: directDiscount,
      status,
      autoRestock = true,
      // Eligible unless the caller says otherwise. See the column comment:
      // a purchase bill is goods for resale, where credit is the normal case,
      // which is the opposite of an expense.
      itcEligible = true,
      amountPaid: initialPaid = 0,
      paymentMethod = 'BANK_TRANSFER',
      paymentReference,
      bankAccountId,
    } = data;

    // The account an initial payment leaves from. Resolved up front: it reads
    // and it can refuse, and the transaction below should do neither.
    const initialBank = await this.bankAccounts.resolveForPayment(
      tenantId,
      paymentMethod,
      bankAccountId,
    );

    if (!items || items.length === 0) {
      throw new BadRequestException(
        'At least one item is required in the purchase invoice.',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      // 1. Resolve or create vendor
      if (!vendorId && vendorName && vendorName.trim()) {
        const existingVendor = await tx.vendor.findFirst({
          where: {
            tenantId,
            name: { equals: vendorName.trim(), mode: 'insensitive' },
            deletedAt: null,
          },
        });

        if (existingVendor) {
          vendorId = existingVendor.id;
        } else {
          // This path wrote the GSTIN and skipped stateCode, which put a
          // vendor created from a bill in the same state as every customer:
          // no place of supply, so the purchase resolves as UNKNOWN.
          const inlineGst = resolvePartyGst({ gstin: vendorGstin });

          const newVendor = await tx.vendor.create({
            data: {
              tenantId,
              name: vendorName.trim(),
              gstin: inlineGst.gstin,
              stateCode: inlineGst.stateCode,
              phone: vendorPhone?.trim() || null,
              address: vendorAddress?.trim() || null,
              bankAccountName: data.vendorBankAccountName?.trim() || null,
              bankAccountNumber: data.vendorBankAccountNumber?.trim() || null,
              bankIfsc: data.vendorBankIfsc?.trim()?.toUpperCase() || null,
              upiId: data.vendorUpiId?.trim() || null,
            },
          });
          vendorId = newVendor.id;
        }
      }

      if (!vendorId) {
        throw new BadRequestException(
          'Vendor is required. Select an existing vendor or enter vendor name.',
        );
      }

      const vendor = await tx.vendor.findFirst({
        where: { id: vendorId, tenantId, deletedAt: null },
      });

      if (!vendor) {
        throw new NotFoundException('Vendor not found.');
      }

      // 2. Generate purchase number with retry/max counter fallback
      const tenant = await tx.tenant.findUnique({
        where: { id: tenantId },
      });
      if (!tenant) {
        throw new NotFoundException('Tenant not found.');
      }

      // The same numbering as every other document type, which also means
      // the supplier bill series now comes from `number_series` for any tenant
      // that has been seeded. This replaced a copy of the read-count-then-walk
      // scheme that lived here.
      const { documentNumber: purchaseNumber } = await generateDocumentNumber(
        tx,
        tenantId,
        {
          delegate: tx.purchaseInvoice,
          numberField: 'purchaseNumber',
          counterField: 'purchaseCounter',
          prefix: tenant.purchasePrefix || 'PUR',
          currentCounter: tenant.purchaseCounter || 0,
          seriesType: 'PURCHASE',
        },
      );

      // 3. Calculate line items, on the same shared maths as every other
      // document type -- including the rupee rounding the purchase side was
      // previously missing, so a purchase invoice and a debit note against it
      // now agree.
      // On a purchase the place of supply is the *buyer's* state -- ours --
      // and the supplier is the other party, so the two state codes go in the
      // opposite slots to a sale. Getting this backwards would claim IGST
      // credit on a local purchase, which is the kind of error GSTR-2B
      // reconciliation surfaces months later.
      const gst = resolveDocumentGst({
        tenant: vendor,
        party: tenant,
        placeOfSupply: data.placeOfSupply ?? tenant.stateCode ?? null,
      });

      const products = await loadProductMap(tx, tenantId, items);

      // Refused rather than warned: a lot's batch and expiry are only
      // knowable while the goods are in front of someone.
      this.stock.assertTrackingSatisfied(products, items);
      const totals = computeDocumentTotals(
        items,
        (item) => products.get(String(item.productId || '').trim()) || null,
        directDiscount,
        'purchasePrice',
        gst.isInterState,
      );

      const documentGst = gst.withTotal(totals.totalAmount);

      const { subTotal, taxAmount, discountAmount, roundOff, totalAmount } =
        totals;
      const processedItems = totals.items.map(toPurchaseItemData);

      // 4. The reference purchase price follows the bill whether or not stock
      // moves, as it always did -- it is what margins are read against.
      //
      // The restock itself is now a StockMovement, written after the purchase
      // invoice exists (step 5a) so the movement can name the document that
      // caused it. The conditions are unchanged: only when `autoRestock` is
      // asked for, the business tracks inventory, and the product is not a
      // service (that last check lives in StockService).
      const shouldRestock = Boolean(autoRestock) && Boolean(tenant.trackInventory);

      for (const line of totals.items) {
        const product = line.productId
          ? products.get(String(line.productId))
          : null;
        if (!product) continue;

        if (compare(line.price, 0) > 0) {
          await tx.product.update({
            where: { id: product.id },
            data: { purchasePrice: line.price },
          });
        }
      }
      const parsedInitialPaid = Math.min(Number(initialPaid || 0), totalAmount);
      const amountDue = totalAmount - parsedInitialPaid;

      // Status determination
      let finalStatus: any = status || 'RECEIVED';
      if (parsedInitialPaid >= totalAmount && totalAmount > 0) {
        finalStatus = 'PAID';
      } else if (parsedInitialPaid > 0) {
        finalStatus = 'PARTIALLY_PAID';
      }

      const purchaseDate = date ? new Date(date) : new Date();
      let calculatedDueDate = dueDate ? new Date(dueDate) : null;
      if (!calculatedDueDate && tenant.dueDays) {
        calculatedDueDate = new Date(purchaseDate);
        calculatedDueDate.setDate(calculatedDueDate.getDate() + tenant.dueDays);
      }

      // 5. Create purchase invoice
      const purchaseInvoice = await tx.purchaseInvoice.create({
        data: {
          tenantId,
          createdById,
          vendorId,
          purchaseNumber,
          billNumber: billNumber?.trim() || null,
          date: purchaseDate,
          dueDate: calculatedDueDate,
          status: finalStatus,
          subTotal,
          taxAmount,
          discountAmount,
          roundOff,
          totalAmount,
          amountPaid: parsedInitialPaid,
          amountDue,
          itcEligible: itcEligible !== false,
          notes: notes?.trim() || null,

          placeOfSupply: documentGst.placeOfSupply,
          supplyType: documentGst.supplyType,
          isInterState: documentGst.isInterState,
          // The determination, not just its result: a return must file
          // STATES_DIFFER and refuse UNKNOWN, and both leave isInterState false.
          placeOfSupplyBasis: documentGst.basis,
          reverseCharge: Boolean(data.reverseCharge),

          items: {
            create: processedItems,
          },
        },
        include: {
          items: true,
          vendor: true,
        },
      });

      // 5a. The goods arriving, on the stock ledger, attributed to this bill
      // and to the exact line behind each movement. The cached
      // `Product.stock` is brought along by StockService.
      if (shouldRestock) {
        await this.stock.recordMovements(tx, {
          tenantId,
          lines: purchaseInvoice.items.map((item: any) => ({
            productId: item.productId,
            qty: item.qty,
            price: item.price,
            sourceItemId: item.id,
            // A purchase is where a lot is born: the batch number and expiry
            // on the supplier's bill are the only authority on what they are,
            // and if they are not captured here they cannot be recovered.
            warehouseId: item.warehouseId,
            batchNumber: item.batchNumber,
            serialNumber: item.serialNumber,
            expiryDate: item.expiryDate,
          })),
          type: 'PURCHASE',
          direction: 'IN',
          sourceType: 'PURCHASE_INVOICE',
          sourceId: purchaseInvoice.id,
          date: purchaseDate,
          narration: `Received on ${purchaseInvoice.purchaseNumber}`,
          createdById,
          trackInventory: true,
          products,
        });
      }

      // 5b. The supplier's bill, in the books: purchases and input GST
      // debited, the supplier credited with the rounded total.
      //
      // Unlike an invoice there is no draft state to wait for -- recording a
      // supplier bill *is* the accounting event -- but a CANCELLED one posts
      // nothing.
      if (finalStatus !== 'CANCELLED') {
        await this.posting.postDocumentSoftly(tx, {
          tenantId,
          doc: purchaseInvoiceDoc(purchaseInvoice),
          createdById,
          strict: await this.posting.isStrict(tx, tenantId),
        });
      }

      // 6. Record payment if initial payment was made
      if (parsedInitialPaid > 0) {
        const initialPayment = await tx.purchasePayment.create({
          data: {
            tenantId,
            vendorId,
            purchaseInvoiceId: purchaseInvoice.id,
            amount: parsedInitialPaid,
            date: purchaseDate,
            method: paymentMethod,
            referenceNo: paymentReference?.trim() || null,
            notes: 'Initial payment upon purchase creation',
            bankAccountId: initialBank.bankAccountId,
          },
          include: {
            bankAccount: { select: { ledger: { select: { code: true } } } },
          },
        });

        // The money leaving is its own voucher, separate from the bill. Two
        // vouchers rather than one combined entry, because that is what they
        // are: the liability arose and then part of it was settled, and a
        // supplier statement has to show both.
        await this.posting.postDocumentSoftly(tx, {
          tenantId,
          doc: paymentMadeDoc(
            { ...initialPayment, vendorId },
            paymentVoucherNumber('PV', initialPayment.id),
          ),
          createdById,
          strict: await this.posting.isStrict(tx, tenantId),
        });
      }

      // 7. Update vendor outstanding balance (Accounts Payable)
      if (finalStatus !== 'CANCELLED' && finalStatus !== 'DRAFT') {
        await tx.vendor.update({
          where: { id: vendorId },
          data: {
            outstandingBalance: { increment: amountDue },
          },
        });
      }

      return purchaseInvoice;
    });
  }

  async delete(tenantId: string, id: string) {
    const purchase = await this.prisma.purchaseInvoice.findFirst({
      where: { id, tenantId, deletedAt: null },
      include: { items: true },
    });

    if (!purchase) {
      throw new NotFoundException('Purchase invoice not found.');
    }

    // A delete reverses stock and marks the bill gone, which changes a closed
    // period's figures just as surely as a create would. It is checked against
    // the bill's own date, not today's.
    await this.fiscalYears.assertPeriodOpen(tenantId, purchase.date, 'purchase');

    return this.prisma.$transaction(async (tx) => {
      // Revert stock if it was received. This is now a reversal on the stock
      // ledger: each movement this bill made gets its opposite appended, and
      // the cached `Product.stock` follows. Nothing is edited or deleted, so
      // the history still shows that the goods came in and went back out.
      //
      // It also reverses exactly what was actually moved -- so a purchase
      // saved with `autoRestock: false`, which never added stock, no longer
      // has stock taken away when it is deleted.
      if (purchase.status !== 'DRAFT' && purchase.status !== 'CANCELLED') {
        await this.stock.reverseSource(
          tx,
          tenantId,
          'PURCHASE_INVOICE',
          purchase.id,
          `Purchase ${purchase.purchaseNumber} deleted`,
        );

        // Revert vendor outstanding balance
        if (compare(purchase.amountDue, 0) > 0) {
          await tx.vendor.update({
            where: { id: purchase.vendorId },
            data: { outstandingBalance: { decrement: purchase.amountDue } },
          });
        }
      }

      // Out of the ledger by reversal, as everywhere else -- a soft-deleted
      // bill is out of every figure the tenant sees, so a Trial Balance must
      // not still carry its purchase and its input tax credit.
      await this.posting.reverseDocument(tx, {
        tenantId,
        sourceType: 'PURCHASE_INVOICE',
        sourceId: purchase.id,
        date: purchase.date,
        narration: `Purchase ${purchase.purchaseNumber} deleted`,
      });

      return tx.purchaseInvoice.update({
        where: { id },
        data: { deletedAt: new Date() },
      });
    });
  }

  // ─── Vendors ───────────────────────────────────────────────────────────────

  async listVendors(tenantId: string, search?: string) {
    const where: any = {
      tenantId,
      deletedAt: null,
    };

    if (search && search.trim()) {
      const q = search.trim();
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { gstin: { contains: q, mode: 'insensitive' } },
        { phone: { contains: q, mode: 'insensitive' } },
      ];
    }

    return this.prisma.vendor.findMany({
      where,
      orderBy: { name: 'asc' },
      include: {
        _count: {
          select: { purchaseInvoices: true },
        },
      },
    });
  }

  async createVendor(tenantId: string, data: any) {
    const {
      name,
      email,
      phone,
      address,
      gstin,
      stateCode,
      bankAccountName,
      bankAccountNumber,
      bankIfsc,
      upiId,
    } = data;

    if (!name || !name.trim()) {
      throw new BadRequestException('Vendor name is required.');
    }

    return this.prisma.vendor.create({
      data: {
        tenantId,
        name: name.trim(),
        email: email?.trim() || null,
        phone: phone?.trim() || null,
        address: address?.trim() || null,
        // Was `gstin.slice(0, 2)`, which stored "AB" for a malformed GSTIN
        // and any two characters for a typo. Derivation now goes through the
        // state master and a bad GSTIN is refused instead of stored.
        ...resolvePartyGst({ gstin, stateCode }),
        bankAccountName: bankAccountName?.trim() || null,
        bankAccountNumber: bankAccountNumber?.trim() || null,
        bankIfsc: bankIfsc?.trim()?.toUpperCase() || null,
        upiId: upiId?.trim() || null,
      },
    });
  }

  async updateVendor(tenantId: string, id: string, data: any) {
    const existing = await this.prisma.vendor.findFirst({
      where: { id, tenantId, deletedAt: null },
    });

    if (!existing) {
      throw new NotFoundException('Vendor not found.');
    }

    const {
      name,
      email,
      phone,
      address,
      gstin,
      stateCode,
      bankAccountName,
      bankAccountNumber,
      bankIfsc,
      upiId,
    } = data;

    return this.prisma.vendor.update({
      where: { id },
      data: {
        ...(name !== undefined && { name: name.trim() }),
        ...(email !== undefined && { email: email?.trim() || null }),
        ...(phone !== undefined && { phone: phone?.trim() || null }),
        ...(address !== undefined && { address: address?.trim() || null }),
        ...resolvePartyGstPatch({ gstin, stateCode }),
        ...(bankAccountName !== undefined && {
          bankAccountName: bankAccountName?.trim() || null,
        }),
        ...(bankAccountNumber !== undefined && {
          bankAccountNumber: bankAccountNumber?.trim() || null,
        }),
        ...(bankIfsc !== undefined && {
          bankIfsc: bankIfsc?.trim()?.toUpperCase() || null,
        }),
        ...(upiId !== undefined && { upiId: upiId?.trim() || null }),
      },
    });
  }

  async recordPayment(tenantId: string, data: any) {
    const {
      vendorId,
      purchaseInvoiceId,
      amount,
      date,
      method,
      referenceNo,
      notes,
      bankAccountId,
    } = data;

    const parsedAmount = Number(amount);
    if (!parsedAmount || parsedAmount <= 0) {
      throw new BadRequestException('Payment amount must be greater than 0.');
    }

    // Which account the money left. A read that can refuse, so it happens
    // before the transaction rather than inside it.
    const paymentBank = await this.bankAccounts.resolveForPayment(
      tenantId,
      method || 'BANK_TRANSFER',
      bankAccountId,
    );

    // A supplier payment moves money, so a closed period refuses it too.
    await this.fiscalYears.assertPeriodOpen(
      tenantId,
      date ? new Date(date) : new Date(),
      'vendor payment',
    );

    return this.prisma.$transaction(async (tx) => {
      const vendor = await tx.vendor.findFirst({
        where: { id: vendorId, tenantId, deletedAt: null },
      });
      if (!vendor) {
        throw new NotFoundException('Vendor not found.');
      }

      let invoice: any = null;
      if (purchaseInvoiceId) {
        invoice = await tx.purchaseInvoice.findFirst({
          where: { id: purchaseInvoiceId, tenantId, deletedAt: null },
        });

        if (invoice) {
          // These three lines used raw JS arithmetic on Prisma `Decimal`
          // objects, which the F1 sweep missed (roadmap R3: "silent
          // misstatement rather than a crash").
          //
          // `Decimal.valueOf()` returns a *string*, so `+` concatenated
          // instead of adding: a 50 payment against a bill with 100 already
          // paid stored `amountPaid` as "10050". `-` happened to work, because
          // it coerces numerically, which is why this survived -- the bill's
          // `amountDue` looked plausible while `amountPaid` was garbage.
          const newAmountPaid = sum(invoice.amountPaid, parsedAmount);
          const newAmountDue = atLeastZero(
            subtract(invoice.totalAmount, newAmountPaid),
          );
          const newStatus = isZero(newAmountDue) ? 'PAID' : 'PARTIALLY_PAID';

          await tx.purchaseInvoice.update({
            where: { id: invoice.id },
            data: {
              amountPaid: newAmountPaid,
              amountDue: newAmountDue,
              status: newStatus,
            },
          });
        }
      }

      // Decrement vendor outstanding balance
      await tx.vendor.update({
        where: { id: vendorId },
        data: {
          outstandingBalance: { decrement: parsedAmount },
        },
      });

      const payment = await tx.purchasePayment.create({
        data: {
          tenantId,
          vendorId,
          purchaseInvoiceId: purchaseInvoiceId || null,
          amount: parsedAmount,
          date: date ? new Date(date) : new Date(),
          method: method || 'BANK_TRANSFER',
          referenceNo: referenceNo?.trim() || null,
          notes: notes?.trim() || null,
          bankAccountId: paymentBank.bankAccountId,
        },
        include: {
          bankAccount: { select: { ledger: { select: { code: true } } } },
        },
      });

      // Supplier debited, cash or bank credited.
      await this.posting.postDocumentSoftly(tx, {
        tenantId,
        doc: paymentMadeDoc(
          payment,
          paymentVoucherNumber('PV', payment.id),
        ),
        strict: await this.posting.isStrict(tx, tenantId),
      });

      return payment;
    });
  }
}
