import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { HealthModule } from './modules/health/health.module';
import { AuthModule } from './modules/auth/auth.module';
import { UsersModule } from './modules/users/users.module';
import { TenantsModule } from './modules/tenants/tenants.module';
import { BusinessModule } from './modules/business/business.module';
import { CustomersModule } from './modules/customers/customers.module';
import { ProductsModule } from './modules/products/products.module';
import { InvoicesModule } from './modules/invoices/invoices.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { ReportsModule } from './modules/reports/reports.module';
import { AdminModule } from './modules/admin/admin.module';
import { PlatformModule } from './modules/platform/platform.module';
import { AppointmentsModule } from './modules/appointments/appointments.module';
import { PurchasesModule } from './modules/purchases/purchases.module';
import { QuotationsModule } from './modules/quotations/quotations.module';
import { SalesOrdersModule } from './modules/sales-orders/sales-orders.module';
import { PurchaseOrdersModule } from './modules/purchase-orders/purchase-orders.module';
import { CreditNotesModule } from './modules/credit-notes/credit-notes.module';
import { DebitNotesModule } from './modules/debit-notes/debit-notes.module';
import { ChallansModule } from './modules/challans/challans.module';
import { PublicDocumentsModule } from './modules/public-documents/public-documents.module';
import { SubscriptionModule } from './modules/subscription/subscription.module';
import { MailModule } from './modules/mail/mail.module';
import { AccountingModule } from './modules/accounting/accounting.module';
import { BankingModule } from './modules/banking/banking.module';
import { BranchesModule } from './modules/branches/branches.module';
import { CurrencyModule } from './modules/currency/currency.module';
import { CostCentresModule } from './modules/cost-centres/cost-centres.module';
import { ExpensesModule } from './modules/expenses/expenses.module';
import { GstModule } from './modules/gst/gst.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      // Real env vars always win; .env files are only a fallback (e.g. Hostinger).
      envFilePath: ['.env', '../../.env'],
    }),
    MailModule,
    SubscriptionModule,
    HealthModule,
    AuthModule,
    UsersModule,
    TenantsModule,
    BusinessModule,
    CustomersModule,
    ProductsModule,
    InvoicesModule,
    PurchasesModule,
    QuotationsModule,
    SalesOrdersModule,
    PurchaseOrdersModule,
    CreditNotesModule,
    DebitNotesModule,
    ChallansModule,
    PublicDocumentsModule,
    PaymentsModule,
    DashboardModule,
    ReportsModule,
    AccountingModule,
    GstModule,
    ExpensesModule,
    BankingModule,
    BranchesModule,
    CurrencyModule,
    CostCentresModule,
    AdminModule,
    PlatformModule,
    AppointmentsModule,
  ],
})
export class AppModule {}
