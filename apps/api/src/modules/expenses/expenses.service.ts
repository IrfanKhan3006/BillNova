import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  allocateExpense,
  buildExpensePosting,
  type Settlement,
} from '@billnova/billing-engine';

import { CostCentresService } from '../cost-centres/cost-centres.service';
import { PrismaService } from '../../database/prisma.service';
import { FiscalYearService } from '../fiscal-years/fiscal-year.service';
import { PostingService } from '../accounting/posting.service';
import { ChartOfAccountsService } from '../accounting/chart-of-accounts.service';
import { generateDocumentNumber } from '../../common/utils/document-number.util';

/**
 * Expenses: money spent running the business rather than on goods to resell.
 *
 * The arithmetic is not here. `allocateExpense` and `buildExpensePosting` in
 * the engine decide where the money goes -- in particular whether the GST is a
 * claimable credit or part of the cost -- because that is a rule about money
 * and belongs where it can be tested without a database. This class does the
 * things only it can: resolve the head against the tenant's chart, take a
 * document number, check the period is open, and post inside the same
 * transaction that writes the row.
 *
 * WHY POSTING IS STRICT HERE AND SOFT ON AN INVOICE
 * An invoice that fails to post is still an invoice: the customer has it, they
 * owe the money, and losing the document to a ledger problem would be worse
 * than losing the ledger entry -- which is why `postDocumentSoftly` exists. An
 * expense is the opposite. Its entire purpose is the accounting entry. An
 * expense row that did not post is a number in a table that appears in no
 * statement, reduces no profit and reconciles to nothing, and the person who
 * typed it would have no way to know. So an expense that cannot post is
 * refused, and the person is told why.
 */

const SETTLEMENTS = new Set(['CASH', 'BANK', 'CREDIT']);

export interface CreateExpenseInput {
  ledgerCode?: string;
  ledgerId?: string;
  date?: string;
  amount: number;
  taxRate?: number;
  cgstAmount?: number;
  sgstAmount?: number;
  igstAmount?: number;
  cessAmount?: number;
  itcEligible: boolean;
  settlement: string;
  vendorId?: string;
  supplierInvoiceNumber?: string;
  supplierInvoiceDate?: string;
  paymentReference?: string;
  narration?: string;
  /** A cost centre's code. Validated against the list, never stored raw. */
  costCentre?: string;
}

@Injectable()
export class ExpensesService {
  constructor(
    private prisma: PrismaService,
    private fiscalYears: FiscalYearService,
    private posting: PostingService,
    private chart: ChartOfAccountsService,
    private costCentres: CostCentresService,
  ) {}

  /**
   * Everything that makes an expense valid, in one place.
   *
   * WHY THIS IS SHARED RATHER THAN DUPLICATED
   *
   * An edit has to apply exactly the rules a create applies. If the two drift,
   * the way to get a forbidden expense into the books is to save a legal one
   * and then edit it -- and the rules here are not cosmetic: they are the ITC
   * question, the GSTIN and supplier-invoice requirements for a credit claim,
   * and the cross-check between the two parties' states and the tax split.
   * Any of those bypassed on the edit path is a wrong GSTR-3B that nobody
   * would find until the department reconciled it.
   *
   * So there is one definition of a valid expense, and both paths call it.
   */
  private async resolveExpense(
    tenantId: string,
    dto: CreateExpenseInput,
  ) {
    const amount = Number(dto.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException(
        'An expense needs an amount greater than zero.',
      );
    }

    // `itcEligible` has no default anywhere -- not in the column, not here.
    // Both defaults are wrong in a way nobody would notice for a quarter.
    if (typeof dto.itcEligible !== 'boolean') {
      throw new BadRequestException(
        'Say whether the GST on this expense can be claimed as input credit. ' +
          'It cannot be guessed: credit is blocked on cars, food, ' +
          'entertainment and works contracts, and blocked tax is part of the ' +
          'cost rather than something you reclaim.',
      );
    }

    const settlement = String(dto.settlement ?? '').toUpperCase();
    if (!SETTLEMENTS.has(settlement)) {
      throw new BadRequestException(
        'How was this settled? Use CASH, BANK or CREDIT.',
      );
    }

    const date = dto.date ? new Date(dto.date) : new Date();
    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException('That expense date is not a date.');
    }
    await this.fiscalYears.assertPeriodOpen(tenantId, date, 'expense');

    // The chart must exist before a head can be resolved against it. Outside
    // any transaction, for the reason recorded on `ensureSeeded`.
    await this.chart.ensureSeeded(tenantId);

    const ledger = await this.resolveHead(tenantId, dto);

    const tax = {
      cgst: Number(dto.cgstAmount ?? 0),
      sgst: Number(dto.sgstAmount ?? 0),
      igst: Number(dto.igstAmount ?? 0),
      cess: Number(dto.cessAmount ?? 0),
    };
    for (const [head, value] of Object.entries(tax)) {
      if (!Number.isFinite(value) || value < 0) {
        throw new BadRequestException(`${head.toUpperCase()} cannot be ${value}.`);
      }
    }

    // CGST/SGST and IGST are mutually exclusive: a supply is intra-state or
    // inter-state, never both. Catching it here keeps an impossible split out
    // of the ledger and out of a return, where it would be a rejection with
    // no explanation attached.
    const intra = tax.cgst > 0 || tax.sgst > 0;
    if (intra && tax.igst > 0) {
      throw new BadRequestException(
        'An expense carries either CGST and SGST or IGST, not both — a supply ' +
          'is intra-state or inter-state.',
      );
    }

    const vendor = dto.vendorId
      ? await this.prisma.vendor.findFirst({
          where: { id: dto.vendorId, tenantId, deletedAt: null },
          select: { id: true, gstin: true, stateCode: true, name: true },
        })
      : null;

    if (dto.vendorId && !vendor) {
      throw new NotFoundException('That supplier does not exist.');
    }

    if (settlement === 'CREDIT' && !vendor) {
      throw new BadRequestException(
        'An unpaid expense has to be owed to someone — name the supplier, or ' +
          'record it as paid by cash or bank.',
      );
    }

    // Claiming credit without the supplier's own invoice number means the
    // expense can never be matched against GSTR-2B. Warned about by refusing,
    // because the alternative is a credit claim that fails reconciliation
    // months later with nothing to trace it to.
    if (dto.itcEligible && (tax.cgst || tax.sgst || tax.igst || tax.cess)) {
      if (!vendor?.gstin) {
        throw new BadRequestException(
          'Input credit needs a supplier with a GSTIN. Either add the GSTIN, ' +
            'or record this as not eligible for credit.',
        );
      }
      if (!dto.supplierInvoiceNumber?.trim()) {
        throw new BadRequestException(
          "Input credit needs the supplier's own invoice number — GSTR-2B " +
            'matches on it, and an expense without one cannot be reconciled.',
        );
      }
    }

    const allocation = allocateExpense({
      taxableValue: amount,
      tax,
      itcEligible: dto.itcEligible,
    });

    const own = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { stateCode: true },
    });

    const gst = this.resolvePlaceOfSupply(own?.stateCode ?? null, vendor);

    // The states and the tax split must agree. They are two independent
    // statements about the same supply -- one from the parties' registrations,
    // one from what the supplier actually charged -- and when they disagree
    // one of them is wrong. Saving it would put a CGST claim against an
    // inter-state supply into the ledger and into table 4 of the 3B, where
    // the department reconciles it against GSTR-2B and asks.
    if (gst.basis === 'STATES_DIFFER' && intra) {
      throw new BadRequestException(
        `This supplier is in state ${vendor?.stateCode} and you are in ` +
          `${own?.stateCode}, which is an inter-state supply — so the tax ` +
          `should be IGST, not CGST and SGST. Check the supplier's invoice.`,
      );
    }
    if (gst.basis === 'STATES_MATCH' && tax.igst > 0) {
      throw new BadRequestException(
        `This supplier is in your own state (${own?.stateCode}), which is an ` +
          `intra-state supply — so the tax should be CGST and SGST, not IGST. ` +
          `Check the supplier's invoice.`,
      );
    }

    // Refused here rather than stored raw: an unvalidated code is how this
    // column spent three phases as free text that no report could group.
    const costCentre = await this.costCentres.resolveCode(
      tenantId,
      dto.costCentre,
    );

    return {
      amount,
      tax,
      settlement,
      date,
      ledger,
      vendor,
      allocation,
      gst,
      costCentre,
    };
  }

  async create(tenantId: string, userId: string | null, dto: CreateExpenseInput) {
    const {
      amount,
      tax,
      settlement,
      date,
      ledger,
      vendor,
      allocation,
      gst,
      costCentre,
    } = await this.resolveExpense(tenantId, dto);

    return this.prisma.$transaction(async (tx) => {
      const tenant = await tx.tenant.findUnique({
        where: { id: tenantId },
        select: { expenseCounter: true, stateCode: true },
      });

      const { documentNumber, nextCounter } = await generateDocumentNumber(
        tx,
        tenantId,
        {
          delegate: tx.expense,
          numberField: 'expenseNumber',
          counterField: 'expenseCounter',
          prefix: 'EXP',
          currentCounter: tenant?.expenseCounter ?? 0,
          seriesType: 'EXPENSE',
        },
      );

      const expense = await tx.expense.create({
        data: {
          tenantId,
          expenseNumber: documentNumber,
          date,
          ledgerId: ledger.id,
          amount,
          ...(dto.taxRate !== undefined && dto.taxRate !== null
            ? { taxRate: Number(dto.taxRate) }
            : {}),
          cgstAmount: tax.cgst,
          sgstAmount: tax.sgst,
          igstAmount: tax.igst,
          cessAmount: tax.cess,
          totalAmount: Number(allocation.total.toFixed(2)),
          itcEligible: dto.itcEligible,
          settlement,
          ...(dto.paymentReference
            ? { paymentReference: dto.paymentReference.trim() }
            : {}),
          ...(vendor ? { vendorId: vendor.id, vendorGstin: vendor.gstin } : {}),
          ...(dto.supplierInvoiceNumber
            ? { supplierInvoiceNumber: dto.supplierInvoiceNumber.trim() }
            : {}),
          ...(dto.supplierInvoiceDate
            ? { supplierInvoiceDate: new Date(dto.supplierInvoiceDate) }
            : {}),
          placeOfSupply: gst.placeOfSupply,
          isInterState: gst.isInterState,
          placeOfSupplyBasis: gst.basis,
          ...(dto.narration ? { narration: dto.narration.trim() } : {}),
          ...(costCentre ? { costCentre } : {}),
          createdById: userId,
        },
        include: { ledger: { select: { code: true, name: true } }, vendor: true },
      });

      await tx.tenant.update({
        where: { id: tenantId },
        data: { expenseCounter: nextCounter },
      });

      // Strict: an expense that cannot post is refused, not saved silently.
      // See the note at the top of this file.
      await this.posting.postDocument(tx, {
        tenantId,
        createdById: userId,
        doc: buildExpensePosting({
          sourceId: expense.id,
          number: expense.expenseNumber,
          date: expense.date,
          expenseLedgerCode: ledger.code,
          taxableValue: amount,
          tax,
          itcEligible: dto.itcEligible,
          settlement: settlement.toLowerCase() as Settlement,
          ...(vendor ? { partyId: vendor.id } : {}),
          ...(expense.narration ? { narration: expense.narration } : {}),
          ...(costCentre ? { costCentre } : {}),
        }),
      });

      return expense;
    });
  }

  /**
   * Finds the head to debit and refuses anything that is not one.
   *
   * The nature check is the point. Nothing stops a caller passing the code for
   * Sundry Debtors, and an expense debited to a receivable balances perfectly
   * while making both the P&L and the balance sheet wrong -- the kind of error
   * that is only ever found by someone reading a statement and frowning.
   */
  private async resolveHead(tenantId: string, dto: CreateExpenseInput) {
    const code = dto.ledgerCode?.trim();
    if (!code && !dto.ledgerId) {
      throw new BadRequestException('Which expense head is this?');
    }

    const ledger = await this.prisma.ledger.findFirst({
      where: {
        tenantId,
        deletedAt: null,
        ...(dto.ledgerId ? { id: dto.ledgerId } : { code }),
      },
      select: {
        id: true,
        code: true,
        name: true,
        nature: true,
        isActive: true,
        isReserved: true,
      },
    });

    if (!ledger) {
      throw new NotFoundException(
        `There is no ledger "${dto.ledgerId ?? code}" in this chart.`,
      );
    }
    if (ledger.nature !== 'EXPENSE') {
      const nature = ledger.nature.toLowerCase();
      const article = /^[aeiou]/.test(nature) ? 'an' : 'a';
      throw new BadRequestException(
        `${ledger.name} is ${article} ${nature} ledger, not an ` +
          `expense head. Debiting an expense to it would balance and still be ` +
          `wrong in both the P&L and the balance sheet.`,
      );
    }
    if (ledger.isReserved) {
      // The dropdown already excludes these. Repeating the rule here is the
      // point: a filtered list is a convenience, not a control, and the write
      // path is the only place a rule actually holds.
      throw new BadRequestException(
        `${ledger.name} is posted to by the system itself — a purchase bill ` +
          `or a sale writes it. Recording an expense against it would ` +
          `misstate gross profit and the Purchase Register while leaving the ` +
          `bottom line right. Pick one of your own expense heads.`,
      );
    }
    if (ledger.isActive === false) {
      throw new BadRequestException(`${ledger.name} is switched off.`);
    }

    return ledger;
  }

  /**
   * Place of supply for an inward supply of services.
   *
   * It is the *recipient's* state -- ours -- not the supplier's, which is the
   * opposite of a sales invoice and the thing most likely to be coded
   * backwards. The supplier's state only decides whether the supply was
   * inter-state. Where we cannot tell, the basis is recorded as UNKNOWN rather
   * than guessed, exactly as Phase 2 does for every other document, so a
   * return refuses the row instead of filing a guess.
   */
  private resolvePlaceOfSupply(
    ownStateCode: string | null,
    vendor: { stateCode?: string | null } | null,
  ): { placeOfSupply: string | null; isInterState: boolean; basis: string } {
    const supplier = vendor?.stateCode ?? null;

    // Derived from the two registrations, never from the tax that was
    // charged. Reading the basis back off the tax split would make the two
    // agree by construction and so would never catch the case where the
    // supplier charged the wrong head -- which is the only reason to record a
    // basis at all.
    if (!ownStateCode || !supplier) {
      return {
        placeOfSupply: ownStateCode,
        isInterState: false,
        basis: 'UNKNOWN',
      };
    }

    return {
      // For an inward supply the place of supply is the recipient's state --
      // ours. The opposite of a sales invoice, and the thing most likely to be
      // coded backwards.
      placeOfSupply: ownStateCode,
      isInterState: supplier !== ownStateCode,
      basis: supplier === ownStateCode ? 'STATES_MATCH' : 'STATES_DIFFER',
    };
  }

  /**
   * The heads an expense may be posted to.
   *
   * Filtered on two things, and the second is the one that matters.
   *
   * EXPENSE nature is what keeps Sundry Debtors out of the dropdown. But
   * nature alone still offered Purchase Account, Cost of Goods Sold, Purchase
   * Return and Round Off -- every one an expense by nature and none of them a
   * thing a person may choose. They are the heads the posting engine writes
   * itself: a purchase bill debits Purchase Account, a sale relieves COGS, and
   * Round Off exists to absorb half a rupee. Booking rent to Purchase Account
   * would balance, pass every check in this file, and then overstate purchases
   * in the Purchase Register, understate gross profit, and disagree with
   * GSTR-2B -- while the P&L's bottom line stayed right, so nobody would look.
   *
   * `isReserved` already marks exactly that set, because it is the flag that
   * stops a ledger being moved between groups. So the rule is: a person may
   * post to a head the engine does not own.
   *
   * The chart is seeded first, so a tenant that has never posted gets a
   * populated list rather than an empty one that looks like a bug.
   */
  async heads(tenantId: string) {
    await this.chart.ensureSeeded(tenantId);

    return this.prisma.ledger.findMany({
      where: {
        tenantId,
        deletedAt: null,
        isActive: true,
        nature: 'EXPENSE',
        isReserved: false,
      },
      select: {
        id: true,
        code: true,
        name: true,
        group: { select: { code: true, name: true } },
      },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
  }

  async list(
    tenantId: string,
    opts: { from?: string; to?: string; ledgerId?: string; vendorId?: string } = {},
  ) {
    const where: any = { tenantId, deletedAt: null };
    if (opts.from || opts.to) {
      where.date = {};
      if (opts.from) where.date.gte = new Date(opts.from);
      if (opts.to) {
        const to = new Date(opts.to);
        to.setHours(23, 59, 59, 999);
        where.date.lte = to;
      }
    }
    if (opts.ledgerId) where.ledgerId = opts.ledgerId;
    if (opts.vendorId) where.vendorId = opts.vendorId;

    return this.prisma.expense.findMany({
      where,
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
      include: {
        ledger: { select: { code: true, name: true } },
        vendor: { select: { id: true, name: true, gstin: true } },
      },
    });
  }

  async get(tenantId: string, id: string) {
    const expense = await this.prisma.expense.findFirst({
      where: { id, tenantId, deletedAt: null },
      include: {
        ledger: { select: { code: true, name: true } },
        vendor: { select: { id: true, name: true, gstin: true } },
      },
    });
    if (!expense) throw new NotFoundException('That expense does not exist.');
    return expense;
  }

  /**
   * Soft-deletes an expense and reverses its journal entry.
   *
   * Reversed rather than deleted: the original entry and its mirror both stay
   * in the books, so a Day Book shows that the expense was recorded and then
   * withdrawn. Deleting the entry would make a past Trial Balance that someone
   * has already printed stop reproducing.
   */
  /**
   * Edit an expense.
   *
   * WHY THIS REVERSES AND RE-POSTS RATHER THAN PATCHING THE ENTRY
   *
   * The journal is append-only. An expense that was posted at 11,800 and is
   * corrected to 10,000 did two things: it stated 11,800, and then it stated
   * 10,000. Both happened, and a Day Book that shows only the second is a Day
   * Book that cannot explain why last week's Trial Balance printed a figure
   * that no longer exists anywhere. Editing the lines in place would also
   * silently move figures inside a period that may already have been
   * reported.
   *
   * So the old entry is reversed, the reversal is dated to the *new* date,
   * and a fresh revision is posted. `repostDocument` does all three inside
   * one transaction, and short-circuits when nothing the ledger cares about
   * changed -- editing a narration does not put a reversal and an identical
   * re-posting into the Day Book.
   *
   * BOTH PERIODS ARE CHECKED, NOT JUST THE NEW ONE
   *
   * Moving an expense out of a closed period is still changing a closed
   * period's figures, even though the new date is open. So the old date must
   * be open too, and the error says which of the two is the problem -- a
   * refusal naming neither is a refusal a user cannot act on.
   */
  async update(
    tenantId: string,
    id: string,
    userId: string | null,
    dto: CreateExpenseInput,
  ) {
    const existing = await this.get(tenantId, id);

    await this.fiscalYears.assertPeriodOpen(
      tenantId,
      existing.date,
      'the expense being edited',
    );

    const {
      amount,
      tax,
      settlement,
      date,
      ledger,
      vendor,
      allocation,
      gst,
      costCentre,
    } = await this.resolveExpense(tenantId, dto);

    return this.prisma.$transaction(async (tx) => {
      const expense = await tx.expense.update({
        where: { id: existing.id },
        data: {
          date,
          ledgerId: ledger.id,
          amount,
          ...(dto.taxRate !== undefined && dto.taxRate !== null
            ? { taxRate: Number(dto.taxRate) }
            : {}),
          cgstAmount: tax.cgst,
          sgstAmount: tax.sgst,
          igstAmount: tax.igst,
          cessAmount: tax.cess,
          totalAmount: Number(allocation.total.toFixed(2)),
          itcEligible: dto.itcEligible,
          settlement,
          // Written as null rather than left alone when absent: an edit that
          // clears the supplier's invoice number has to clear it, or the row
          // keeps a value the user has deliberately removed.
          paymentReference: dto.paymentReference?.trim() || null,
          vendorId: vendor?.id ?? null,
          vendorGstin: vendor?.gstin ?? null,
          supplierInvoiceNumber: dto.supplierInvoiceNumber?.trim() || null,
          supplierInvoiceDate: dto.supplierInvoiceDate
            ? new Date(dto.supplierInvoiceDate)
            : null,
          placeOfSupply: gst.placeOfSupply,
          isInterState: gst.isInterState,
          placeOfSupplyBasis: gst.basis,
          narration: dto.narration?.trim() || null,
          costCentre,
        },
        include: {
          ledger: { select: { code: true, name: true } },
          vendor: true,
        },
      });

      const result = await this.posting.repostDocument(tx, {
        tenantId,
        createdById: userId,
        doc: buildExpensePosting({
          sourceId: expense.id,
          // The expense number never changes on an edit. It is the same
          // document, and a new number would put a second expense in the
          // register that nobody raised.
          number: expense.expenseNumber,
          date: expense.date,
          expenseLedgerCode: ledger.code,
          taxableValue: amount,
          tax,
          itcEligible: dto.itcEligible,
          settlement: settlement.toLowerCase() as Settlement,
          ...(vendor ? { partyId: vendor.id } : {}),
          ...(expense.narration ? { narration: expense.narration } : {}),
          ...(costCentre ? { costCentre } : {}),
        }),
      });

      return {
        ...expense,
        /**
         * Said back to the caller, because "saved" and "saved and the books
         * were corrected" are different events and the second deserves to be
         * visible.
         */
        ledgerEffect: result.unchanged
          ? 'Nothing the accounts care about changed, so the books were left alone.'
          : 'The original entry was reversed and a new one posted. Both stay ' +
            'in the Day Book, which is what makes the correction auditable.',
        revision: result.revision,
      };
    });
  }

  async remove(tenantId: string, id: string, userId: string | null) {
    const expense = await this.get(tenantId, id);
    await this.fiscalYears.assertPeriodOpen(tenantId, expense.date, 'expense');

    return this.prisma.$transaction(async (tx) => {
      await this.posting.reverseDocument(tx, {
        tenantId,
        sourceType: 'EXPENSE',
        sourceId: expense.id,
        // Dated today, not back into the expense's own period: if that period
        // has since closed, back-dating the reversal would move figures a
        // closed period has already reported.
        date: new Date(),
        createdById: userId,
        narration: `Reversal of ${expense.expenseNumber}`,
      });

      return tx.expense.update({
        where: { id: expense.id },
        data: { deletedAt: new Date() },
      });
    });
  }
}
