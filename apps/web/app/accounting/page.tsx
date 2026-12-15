'use client';

/**
 * Accounting — the statements (roadmap Phase 1).
 *
 * One page with tabs rather than six pages, because every statement takes the
 * same period and a CA moves between them constantly: the Trial Balance is
 * checked, then the P&L that nets out of it, then the Balance Sheet. Making
 * the period a shared bit of state is the whole point.
 *
 * Every figure here is read from `journal_lines`. Nothing on this page comes
 * from an invoice, which is why it can disagree with Reports — that page sums
 * documents. The two answer different questions and the boundary is deliberate
 * (roadmap section 2.4).
 */

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import SidebarLayout from '../components/SidebarLayout';
import FeatureGate from '../components/FeatureGate';
import { api } from '../lib/api';
import { useAuthStore } from '../store/authStore';
import { downloadCsv } from '../lib/exportCsv';
import {
  NATURE_LABEL,
  amountOrBlank,
  currentFinancialYear,
  financialYearLabel,
  formatAmount,
  formatDate,
  formatRupees,
  isNotEnabledError,
  periodParams,
} from '../lib/accounting';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ChevronRight,
  Download,
  Landmark,
  Layers,
  RefreshCw,
  Scale,
  TrendingUp,
  Users,
  XCircle,
} from 'lucide-react';

type Tab =
  | 'trial-balance'
  | 'profit-and-loss'
  | 'balance-sheet'
  | 'day-book'
  | 'parties'
  | 'chart';

const TABS: { key: Tab; label: string; icon: any }[] = [
  { key: 'trial-balance', label: 'Trial Balance', icon: Scale },
  { key: 'profit-and-loss', label: 'Profit & Loss', icon: TrendingUp },
  { key: 'balance-sheet', label: 'Balance Sheet', icon: Landmark },
  { key: 'day-book', label: 'Day Book', icon: BookOpen },
  { key: 'parties', label: 'Party Balances', icon: Users },
  { key: 'chart', label: 'Chart of Accounts', icon: Layers },
];

export default function AccountingPage() {
  const { user } = useAuthStore();
  const fy = currentFinancialYear();

  const [tab, setTab] = useState<Tab>('trial-balance');
  const [from, setFrom] = useState(fy.from);
  const [to, setTo] = useState(fy.to);
  const [which, setWhich] = useState<'DEBTORS' | 'CREDITORS'>('DEBTORS');

  /**
   * The loaded statement, tagged with the tab it was fetched for.
   *
   * Tagging matters: switching tab re-renders immediately but the fetch
   * resolves later, so for one render the new tab would otherwise be handed
   * the PREVIOUS tab's response. The shapes differ -- a Trial Balance has no
   * `expenses` -- so the new panel read undefined and threw, taking the whole
   * page down with it. Rendering only when the tag matches makes that
   * impossible rather than merely unlikely.
   */
  const [payload, setPayload] = useState<{ tab: Tab; data: any } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notEnabled, setNotEnabled] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = periodParams(from, to);
      let result;
      if (tab === 'parties') {
        result = await api.get(`/accounting/party-balances/${which}`, { to });
      } else if (tab === 'chart') {
        result = await api.get('/accounting/chart');
      } else if (tab === 'day-book') {
        result = await api.get('/accounting/day-book', { ...params, limit: '200' });
      } else {
        result = await api.get(`/accounting/${tab}`, params);
      }
      setPayload({ tab, data: result });
      setNotEnabled(false);
    } catch (err) {
      if (isNotEnabledError(err)) {
        setNotEnabled(true);
      } else {
        setError(err instanceof Error ? err.message : 'Could not load this statement');
      }
      setPayload(null);
    } finally {
      setLoading(false);
    }
  }, [tab, from, to, which]);

  useEffect(() => {
    load();
  }, [load]);

  /** Only ever the active tab's own response. Null while a switch is in flight. */
  const data = payload && payload.tab === tab ? payload.data : null;

  // ── CSV ───────────────────────────────────────────────────────────────────
  const exportCsv = () => {
    if (!data) return;
    const stamp = `${from || 'start'}_to_${to || 'today'}`;
    if (tab === 'trial-balance') {
      downloadCsv(
        `trial-balance_${stamp}.csv`,
        ['Code', 'Ledger', 'Nature', 'Debit', 'Credit'],
        [
          ...data.rows.map((r: any) => [r.ledger, r.name, r.nature, r.debit, r.credit]),
          ['', 'TOTAL', '', data.totalDebit, data.totalCredit],
        ],
      );
    } else if (tab === 'profit-and-loss') {
      downloadCsv(
        `profit-and-loss_${stamp}.csv`,
        ['Section', 'Code', 'Ledger', 'Amount'],
        [
          ...data.income.map((r: any) => ['Income', r.ledger, r.name, r.amount]),
          ['', '', 'Total Income', data.totalIncome],
          ...data.expenses.map((r: any) => ['Expense', r.ledger, r.name, r.amount]),
          ['', '', 'Total Expenses', data.totalExpenses],
          ['', '', 'Net Profit', data.netProfit],
        ],
      );
    } else if (tab === 'balance-sheet') {
      downloadCsv(
        `balance-sheet_${stamp}.csv`,
        ['Section', 'Code', 'Ledger', 'Amount'],
        [
          ...data.assets.map((r: any) => ['Asset', r.ledger, r.name, r.amount]),
          ['', '', 'Total Assets', data.totalAssets],
          ...data.liabilities.map((r: any) => ['Liability', r.ledger, r.name, r.amount]),
          ...data.equity.map((r: any) => ['Equity', r.ledger, r.name, r.amount]),
          ['', '', 'Net Profit for period', data.netProfit],
          ['', '', 'Total Liabilities & Equity', data.totalLiabilities + data.totalEquity + data.netProfit],
        ],
      );
    } else if (tab === 'parties') {
      downloadCsv(
        `${which.toLowerCase()}_${to || 'today'}.csv`,
        ['Party', 'Phone', 'Debit', 'Credit', 'Balance'],
        [
          ...data.rows.map((r: any) => [r.name, r.phone ?? '', r.debit, r.credit, r.balance]),
          ['TOTAL', '', '', '', data.total],
        ],
      );
    } else if (tab === 'day-book') {
      downloadCsv(
        `day-book_${stamp}.csv`,
        ['Date', 'Voucher', 'Number', 'Ledger', 'Debit', 'Credit', 'Narration'],
        (data.entries ?? []).flatMap((e: any) =>
          (e.lines ?? []).map((l: any) => [
            formatDate(e.date),
            e.voucherType,
            e.voucherNumber,
            l.name,
            l.debit,
            l.credit,
            e.narration ?? '',
          ]),
        ),
      );
    }
  };

  const canExport = data && tab !== 'chart';

  return (
    <SidebarLayout>
      <FeatureGate featureKey="accountingEnabled" featureName="Accounting">
        <div className="space-y-6">
          {/* Header */}
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2">
                <Scale className="h-6 w-6 text-purple-500" />
                Accounting
              </h1>
              <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
                Statements read from the ledger, not from your bills.{' '}
                <span className="text-zinc-400 dark:text-zinc-500">
                  Figures here can differ from Reports, which sums documents instead.
                </span>
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Link
                href="/accounting/vouchers"
                className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 px-4 py-2 text-xs font-semibold hover:bg-zinc-50 dark:hover:bg-zinc-800 transition"
              >
                Raise a voucher
              </Link>
              {canExport && (
                <button
                  onClick={exportCsv}
                  className="flex items-center gap-2 rounded-xl bg-purple-500 px-4 py-2 text-xs font-extrabold text-white hover:bg-purple-400 transition"
                >
                  <Download className="h-3.5 w-3.5" />
                  Export CSV
                </button>
              )}
            </div>
          </div>

          {/* Period */}
          <div className="flex flex-wrap items-end gap-3 rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/50 p-4">
            <div>
              <label className="block text-[10px] font-bold uppercase tracking-wider text-zinc-500 mb-1">
                {tab === 'parties' ? 'As on' : 'From'}
              </label>
              {tab !== 'parties' && (
                <input
                  type="date"
                  value={from}
                  onChange={(e) => setFrom(e.target.value)}
                  className="rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-2 text-sm"
                />
              )}
              {tab === 'parties' && (
                <input
                  type="date"
                  value={to}
                  onChange={(e) => setTo(e.target.value)}
                  className="rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-2 text-sm"
                />
              )}
            </div>
            {tab !== 'parties' && (
              <div>
                <label className="block text-[10px] font-bold uppercase tracking-wider text-zinc-500 mb-1">
                  To
                </label>
                <input
                  type="date"
                  value={to}
                  onChange={(e) => setTo(e.target.value)}
                  className="rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-2 text-sm"
                />
              </div>
            )}
            <button
              onClick={() => {
                const y = currentFinancialYear();
                setFrom(y.from);
                setTo(y.to);
              }}
              className="rounded-lg border border-zinc-200 dark:border-zinc-700 px-3 py-2 text-xs font-semibold text-zinc-600 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800 transition"
            >
              {financialYearLabel(fy.from)}
            </button>
            <button
              onClick={load}
              disabled={loading}
              className="flex items-center gap-2 rounded-lg border border-zinc-200 dark:border-zinc-700 px-3 py-2 text-xs font-semibold hover:bg-zinc-50 dark:hover:bg-zinc-800 transition disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
            {tab === 'parties' && (
              <div className="flex rounded-lg border border-zinc-200 dark:border-zinc-700 overflow-hidden">
                {(['DEBTORS', 'CREDITORS'] as const).map((w) => (
                  <button
                    key={w}
                    onClick={() => setWhich(w)}
                    className={`px-3 py-2 text-xs font-semibold transition ${
                      which === w
                        ? 'bg-purple-500 text-white'
                        : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800'
                    }`}
                  >
                    {w === 'DEBTORS' ? 'Receivable' : 'Payable'}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Tabs */}
          <div className="flex gap-1 overflow-x-auto border-b border-zinc-200 dark:border-zinc-800">
            {TABS.map(({ key, label, icon: Icon }) => (
              <button
                key={key}
                onClick={() => setTab(key)}
                className={`flex items-center gap-2 whitespace-nowrap border-b-2 px-4 py-2.5 text-xs font-bold transition ${
                  tab === key
                    ? 'border-purple-500 text-purple-600 dark:text-purple-400'
                    : 'border-transparent text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {label}
              </button>
            ))}
          </div>

          {/* Body */}
          {notEnabled ? (
            <NotEnabled />
          ) : error ? (
            <div className="flex items-start gap-3 rounded-2xl border border-red-200 dark:border-red-900/40 bg-red-50 dark:bg-red-950/20 p-4 text-sm text-red-700 dark:text-red-300">
              <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
          ) : !data ? (
            <Skeleton />
          ) : (
            <>
              {tab === 'trial-balance' && <TrialBalance data={data} />}
              {tab === 'profit-and-loss' && <ProfitAndLoss data={data} />}
              {tab === 'balance-sheet' && <BalanceSheet data={data} />}
              {tab === 'day-book' && <DayBook data={data} />}
              {tab === 'parties' && <PartyBalances data={data} which={which} />}
              {tab === 'chart' && <ChartOfAccounts groups={data} />}
            </>
          )}
        </div>
      </FeatureGate>
    </SidebarLayout>
  );
}

// ── shared bits ─────────────────────────────────────────────────────────────

function Skeleton() {
  return (
    <div className="space-y-2">
      {[...Array(8)].map((_, i) => (
        <div
          key={i}
          className="h-10 animate-pulse rounded-lg bg-zinc-100 dark:bg-zinc-900"
        />
      ))}
    </div>
  );
}

function NotEnabled() {
  return (
    <div className="rounded-2xl border border-amber-200 dark:border-amber-900/40 bg-amber-50 dark:bg-amber-950/20 p-6">
      <h3 className="flex items-center gap-2 text-sm font-bold text-amber-900 dark:text-amber-200">
        <AlertTriangle className="h-4 w-4" />
        Accounting is not switched on for this business yet
      </h3>
      <p className="mt-2 text-sm text-amber-800 dark:text-amber-300/80 leading-relaxed">
        Your ledger is already being built in the background — every bill, purchase
        and payment is posted to it. The statements stay hidden until the chart of
        accounts has been reviewed by an accountant, so that nobody files a return
        off figures nobody has checked.
      </p>
    </div>
  );
}

function Card({
  title,
  children,
  right,
}: {
  title: string;
  children: React.ReactNode;
  right?: React.ReactNode;
}) {
  return (
    <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/50 overflow-hidden">
      <div className="flex items-center justify-between border-b border-zinc-200 dark:border-zinc-800 px-4 py-3">
        <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-500">
          {title}
        </h3>
        {right}
      </div>
      {children}
    </div>
  );
}

function LedgerLink({ code, name }: { code: string; name: string }) {
  return (
    <Link
      href={`/accounting/ledger/${encodeURIComponent(code)}`}
      className="hover:text-purple-600 dark:hover:text-purple-400 hover:underline"
    >
      {name}
    </Link>
  );
}

/**
 * The tie/balance badge.
 *
 * This is the first thing a CA looks at, so it is loud. A Trial Balance that
 * does not tie means a journal line was written outside the posting service,
 * which no code path does — so if this ever shows red, it is a real defect and
 * not a rounding artefact. There is no epsilon in the comparison.
 */
function TieBadge({ ok, label, difference }: { ok: boolean; label: string; difference?: number }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[10px] font-extrabold uppercase tracking-wider ${
        ok
          ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400'
          : 'bg-red-100 text-red-700 dark:bg-red-950/40 dark:text-red-400'
      }`}
    >
      {ok ? <CheckCircle2 className="h-3 w-3" /> : <XCircle className="h-3 w-3" />}
      {ok ? label : `${label} off by ${formatAmount(difference)}`}
    </span>
  );
}

// ── Trial Balance ───────────────────────────────────────────────────────────

function TrialBalance({ data }: { data: any }) {
  const rows = data?.rows ?? [];
  if (!rows.length) return <Empty />;
  return (
    <Card
      title="Trial Balance"
      right={<TieBadge ok={data.ties} label={data.ties ? 'Ties' : 'Does not tie'} difference={data.difference} />}
    >
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-zinc-50 dark:bg-zinc-900 text-[10px] uppercase tracking-wider text-zinc-500">
            <tr>
              <th className="px-4 py-2.5 text-left font-bold">Ledger</th>
              <th className="px-4 py-2.5 text-left font-bold">Nature</th>
              <th className="px-4 py-2.5 text-right font-bold">Debit</th>
              <th className="px-4 py-2.5 text-right font-bold">Credit</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
            {rows.map((r: any) => (
              <tr key={r.ledger} className="hover:bg-zinc-50 dark:hover:bg-zinc-900/60">
                <td className="px-4 py-2.5 font-medium">
                  <LedgerLink code={r.ledger} name={r.name} />
                </td>
                <td className="px-4 py-2.5 text-xs text-zinc-500">
                  {NATURE_LABEL[r.nature] ?? r.nature}
                </td>
                <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                  {amountOrBlank(r.debit)}
                </td>
                <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                  {amountOrBlank(r.credit)}
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot className="border-t-2 border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 font-bold">
            <tr>
              <td className="px-4 py-3" colSpan={2}>
                Total
              </td>
              <td className="px-4 py-3 text-right font-mono tabular-nums">
                {formatAmount(data.totalDebit)}
              </td>
              <td className="px-4 py-3 text-right font-mono tabular-nums">
                {formatAmount(data.totalCredit)}
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
    </Card>
  );
}

// ── Profit & Loss ───────────────────────────────────────────────────────────

function ProfitAndLoss({ data }: { data: any }) {
  const profit = Number(data.netProfit) >= 0;
  return (
    <div className="space-y-4">
      {/* The stock warning. Roadmap R9 — see the note below. */}
      <StockCaveat
        expenses={data?.expenses ?? []}
        closingStock={data?.closingStock}
      />

      <div className="grid gap-4 md:grid-cols-2">
        <Section title="Income" rows={data?.income ?? []} total={data?.totalIncome ?? 0} tone="emerald" />
        <Section title="Expenses" rows={data?.expenses ?? []} total={data?.totalExpenses ?? 0} tone="rose" />
      </div>

      <div
        className={`rounded-2xl border p-5 ${
          profit
            ? 'border-emerald-200 dark:border-emerald-900/40 bg-emerald-50 dark:bg-emerald-950/20'
            : 'border-rose-200 dark:border-rose-900/40 bg-rose-50 dark:bg-rose-950/20'
        }`}
      >
        <p className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">
          {profit ? 'Net Profit' : 'Net Loss'}
        </p>
        <p
          className={`mt-1 text-3xl font-extrabold font-mono tabular-nums ${
            profit
              ? 'text-emerald-700 dark:text-emerald-400'
              : 'text-rose-700 dark:text-rose-400'
          }`}
        >
          {formatRupees(Math.abs(Number(data.netProfit)))}
        </p>
        <p className="mt-1 text-xs text-zinc-500">
          Income {formatRupees(data.totalIncome)} less expenses{' '}
          {formatRupees(data.totalExpenses)}
        </p>
      </div>
    </div>
  );
}

/**
 * Warns when purchases are sitting in the P&L with no closing stock.
 *
 * This is roadmap R9, and it was the single most likely reason a user calls
 * the figures wrong: purchases are expensed the moment goods are received, so
 * a trader's P&L charges the whole year's buying to the year and reports a
 * loss the business did not make. It is arithmetically right and still
 * misleading, so the statement says so rather than letting someone read a loss
 * and panic.
 *
 * Since closing stock can now be posted, the question this answers is
 * narrower: *does the period being read end on a date that has been closed?*
 *
 * The case worth being careful about — a closing entry is dated the period end
 * and its reversal the next day, so any span containing both nets to nil,
 * correctly, because stock carried out of one period is carried into the next.
 * Read the whole year after closing only at 31 December and the pair cancels,
 * the purchases stand undiminished, and the statement looks exactly as it did
 * before any of this existed. Nothing is wrong and the figures cannot say so,
 * which is why the three cases are spelled out separately below.
 */
function StockCaveat({
  expenses,
  closingStock,
}: {
  expenses: any[];
  closingStock?: {
    posted: boolean;
    atPeriodEnd: { asOn: string; amount: number; method: string } | null;
    latest: { asOn: string; amount: number } | null;
    openEnded: boolean;
  };
}) {
  const purchases = (expenses ?? []).find((e) => e.ledger === 'PURCHASES');
  if (!purchases || Number(purchases.amount) === 0) return null;

  // Closed to exactly this period's end: the figures are right, and the
  // statement says which figure and on what basis rather than going silent.
  if (closingStock?.atPeriodEnd) {
    const { asOn, amount, method } = closingStock.atPeriodEnd;
    return (
      <div className="flex items-start gap-3 rounded-2xl border border-emerald-200 dark:border-emerald-900/40 bg-emerald-50 dark:bg-emerald-950/20 p-4">
        <div className="text-xs leading-relaxed text-emerald-900 dark:text-emerald-200/90">
          <span className="font-bold">
            Closing stock of {formatRupees(amount)} is included.
          </span>{' '}
          Valued at cost ({method === 'WEIGHTED_AVERAGE' ? 'weighted average' : 'FIFO'}) as at{' '}
          {formatDate(asOn)}, so goods bought and not yet sold are carried as an
          asset instead of being charged to this period.
        </div>
      </div>
    );
  }

  const openEnded = closingStock?.openEnded;
  const latest = closingStock?.latest;

  return (
    <div className="flex items-start gap-3 rounded-2xl border border-amber-200 dark:border-amber-900/40 bg-amber-50 dark:bg-amber-950/20 p-4">
      <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0 text-amber-600 dark:text-amber-500" />
      <div className="text-xs leading-relaxed text-amber-900 dark:text-amber-200/90">
        <span className="font-bold">Closing stock is not included here.</span>{' '}
        Purchases of {formatRupees(purchases.amount)} are charged to this period in
        full, including goods you have bought but not yet sold, so this
        overstates your expenses and understates your profit.{' '}
        {openEnded ? (
          <>
            This statement has no end date, and closing stock belongs to a
            period end — give it a “to” date and close that date on the Stock
            page.
          </>
        ) : latest ? (
          <>
            Stock was last closed on {formatDate(latest.asOn)} at{' '}
            {formatRupees(latest.amount)}. A closing is carried back out on the
            following day, so a statement that spans both the closing and its
            reversal shows neither — close the date this statement ends on, or
            read it up to {formatDate(latest.asOn)}.
          </>
        ) : (
          <>Post it from the Closing stock tab on the Stock page.</>
        )}
      </div>
    </div>
  );
}

function Section({
  title,
  rows,
  total,
  tone,
}: {
  title: string;
  rows: any[];
  total: number;
  tone: 'emerald' | 'rose';
}) {
  rows = rows ?? [];
  return (
    <Card title={title}>
      {!rows.length ? (
        <p className="px-4 py-6 text-center text-xs text-zinc-500">Nothing in this period</p>
      ) : (
        <table className="w-full text-sm">
          <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
            {rows.map((r: any) => (
              <tr key={r.ledger} className="hover:bg-zinc-50 dark:hover:bg-zinc-900/60">
                <td className="px-4 py-2.5">
                  <LedgerLink code={r.ledger} name={r.name} />
                </td>
                <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                  {formatAmount(r.amount)}
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot className="border-t-2 border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900">
            <tr className="font-bold">
              <td className="px-4 py-3">Total {title}</td>
              <td
                className={`px-4 py-3 text-right font-mono tabular-nums ${
                  tone === 'emerald'
                    ? 'text-emerald-700 dark:text-emerald-400'
                    : 'text-rose-700 dark:text-rose-400'
                }`}
              >
                {formatAmount(total)}
              </td>
            </tr>
          </tfoot>
        </table>
      )}
    </Card>
  );
}

// ── Balance Sheet ───────────────────────────────────────────────────────────

function BalanceSheet({ data }: { data: any }) {
  const fundsTotal =
    Number(data.totalLiabilities) + Number(data.totalEquity) + Number(data.netProfit);

  return (
    <div className="space-y-4">
      <div className="flex justify-end">
        <TieBadge
          ok={data.balances}
          label={data.balances ? 'Balances' : 'Does not balance'}
          difference={data.difference}
        />
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <Card title="Assets">
          <SimpleRows rows={data?.assets ?? []} />
          <Total label="Total Assets" value={data.totalAssets} />
        </Card>
        <Card title="Liabilities & Equity">
          <SimpleRows rows={[...(data?.liabilities ?? []), ...(data?.equity ?? [])]} />
          {Number(data.netProfit) !== 0 && (
            <div className="flex items-center justify-between border-t border-zinc-100 dark:border-zinc-800 px-4 py-2.5 text-sm">
              <span className="italic text-zinc-600 dark:text-zinc-400">
                {Number(data.netProfit) >= 0 ? 'Profit' : 'Loss'} for the period
              </span>
              <span className="font-mono tabular-nums">{formatAmount(data.netProfit)}</span>
            </div>
          )}
          <Total label="Total Liabilities & Equity" value={fundsTotal} />
        </Card>
      </div>
      <p className="text-xs text-zinc-500 leading-relaxed">
        The period&apos;s profit appears on the funds side because it is only
        transferred to capital when the year is closed. Without it the sheet
        cannot balance — that is the accounting identity, not a workaround.
      </p>
    </div>
  );
}

function SimpleRows({ rows }: { rows: any[] }) {
  rows = rows ?? [];
  if (!rows.length) {
    return <p className="px-4 py-6 text-center text-xs text-zinc-500">Nothing to show</p>;
  }
  return (
    <table className="w-full text-sm">
      <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
        {rows.map((r: any) => (
          <tr key={r.ledger} className="hover:bg-zinc-50 dark:hover:bg-zinc-900/60">
            <td className="px-4 py-2.5">
              <LedgerLink code={r.ledger} name={r.name} />
            </td>
            <td className="px-4 py-2.5 text-right font-mono tabular-nums">
              {formatAmount(r.amount)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Total({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex items-center justify-between border-t-2 border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 px-4 py-3 text-sm font-bold">
      <span>{label}</span>
      <span className="font-mono tabular-nums">{formatAmount(value)}</span>
    </div>
  );
}

// ── Day Book ────────────────────────────────────────────────────────────────

function DayBook({ data }: { data: any }) {
  const entries = data?.entries ?? [];
  if (!entries.length) return <Empty />;
  return (
    <Card
      title="Day Book"
      right={
        <span className="text-[10px] font-semibold text-zinc-500">
          {entries.length} of {data?.total ?? 0} vouchers
        </span>
      }
    >
      <div className="divide-y divide-zinc-100 dark:divide-zinc-800">
        {entries.map((e: any) => (
          <div key={e.id} className="px-4 py-3">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-mono text-zinc-500">{formatDate(e.date)}</span>
              <span className="rounded bg-zinc-100 dark:bg-zinc-800 px-1.5 py-0.5 font-bold uppercase tracking-wider text-[10px]">
                {e.voucherType}
              </span>
              <span className="font-semibold">{e.voucherNumber}</span>
              {e.isManual && (
                <span className="rounded bg-sky-100 text-sky-700 dark:bg-sky-950/40 dark:text-sky-400 px-1.5 py-0.5 text-[10px] font-bold">
                  MANUAL
                </span>
              )}
              {e.isReversal && (
                <span className="rounded bg-amber-100 text-amber-700 dark:bg-amber-950/40 dark:text-amber-400 px-1.5 py-0.5 text-[10px] font-bold">
                  REVERSAL
                </span>
              )}
              {e.superseded && (
                <span className="rounded bg-zinc-200 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400 px-1.5 py-0.5 text-[10px] font-bold line-through">
                  SUPERSEDED
                </span>
              )}
              <span className="ml-auto font-mono tabular-nums font-semibold">
                {formatRupees(e.totalDebit)}
              </span>
            </div>
            {e.narration && (
              <p className="mt-1 text-xs italic text-zinc-500">{e.narration}</p>
            )}
            <table className="mt-2 w-full text-xs">
              <tbody>
                {(e.lines ?? []).map((l: any, i: number) => (
                  <tr key={i}>
                    <td className="py-1 pl-4 text-zinc-600 dark:text-zinc-300">
                      <LedgerLink code={l.ledger} name={l.name} />
                    </td>
                    <td className="py-1 w-28 text-right font-mono tabular-nums">
                      {amountOrBlank(l.debit)}
                    </td>
                    <td className="py-1 w-28 text-right font-mono tabular-nums text-zinc-500">
                      {amountOrBlank(l.credit)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
      </div>
    </Card>
  );
}

// ── Party balances ──────────────────────────────────────────────────────────

function PartyBalances({ data, which }: { data: any; which: string }) {
  const rows = data?.rows ?? [];
  if (!rows.length) return <Empty />;
  return (
    <Card
      title={which === 'DEBTORS' ? 'Receivable from customers' : 'Payable to suppliers'}
      right={
        <span className="text-[10px] font-semibold text-zinc-500">
          via control ledger {data?.ledger ?? ''}
        </span>
      }
    >
      <table className="w-full text-sm">
        <thead className="bg-zinc-50 dark:bg-zinc-900 text-[10px] uppercase tracking-wider text-zinc-500">
          <tr>
            <th className="px-4 py-2.5 text-left font-bold">Party</th>
            <th className="px-4 py-2.5 text-right font-bold">Debit</th>
            <th className="px-4 py-2.5 text-right font-bold">Credit</th>
            <th className="px-4 py-2.5 text-right font-bold">Balance</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
          {rows.map((r: any) => (
            <tr key={r.partyId ?? 'none'} className="hover:bg-zinc-50 dark:hover:bg-zinc-900/60">
              <td className="px-4 py-2.5">
                <span className="font-medium">{r.name}</span>
                {r.phone && <span className="ml-2 text-xs text-zinc-500">{r.phone}</span>}
              </td>
              <td className="px-4 py-2.5 text-right font-mono tabular-nums text-zinc-500">
                {amountOrBlank(r.debit)}
              </td>
              <td className="px-4 py-2.5 text-right font-mono tabular-nums text-zinc-500">
                {amountOrBlank(r.credit)}
              </td>
              <td className="px-4 py-2.5 text-right font-mono tabular-nums font-semibold">
                {formatAmount(r.balance)}
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot className="border-t-2 border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 font-bold">
          <tr>
            <td className="px-4 py-3" colSpan={3}>
              Total
            </td>
            <td className="px-4 py-3 text-right font-mono tabular-nums">
              {formatAmount(data?.total ?? 0)}
            </td>
          </tr>
        </tfoot>
      </table>
    </Card>
  );
}

// ── Chart of accounts ───────────────────────────────────────────────────────

function ChartOfAccounts({ groups }: { groups: any[] }) {
  if (!Array.isArray(groups) || !groups.length) return <Empty />;
  return (
    <Card title="Chart of Accounts">
      <div className="p-2">
        {groups.map((g) => (
          <GroupNode key={g.id} group={g} depth={0} />
        ))}
      </div>
    </Card>
  );
}

function GroupNode({ group, depth }: { group: any; depth: number }) {
  const [open, setOpen] = useState(depth < 1);
  const hasChildren = group.children?.length || group.ledgers?.length;

  return (
    <div>
      <button
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-zinc-50 dark:hover:bg-zinc-800/60 transition"
        style={{ paddingLeft: `${depth * 16 + 8}px` }}
      >
        {hasChildren ? (
          <ChevronRight
            className={`h-3.5 w-3.5 shrink-0 text-zinc-400 transition-transform ${open ? 'rotate-90' : ''}`}
          />
        ) : (
          <span className="w-3.5" />
        )}
        <span className="font-semibold">{group.name}</span>
        <span className="text-[10px] font-mono text-zinc-400">{group.code}</span>
      </button>

      {open && (
        <>
          {group.ledgers?.map((l: any) => (
            <div
              key={l.id}
              className="flex items-center gap-2 rounded-lg px-2 py-1 text-sm hover:bg-zinc-50 dark:hover:bg-zinc-800/60"
              style={{ paddingLeft: `${(depth + 1) * 16 + 22}px` }}
            >
              <LedgerLink code={l.code} name={l.name} />
              <span className="text-[10px] font-mono text-zinc-400">{l.code}</span>
              {l.isReserved && (
                <span
                  title="The posting engine writes to this account automatically"
                  className="rounded bg-zinc-100 dark:bg-zinc-800 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-zinc-500"
                >
                  system
                </span>
              )}
            </div>
          ))}
          {group.children?.map((c: any) => (
            <GroupNode key={c.id} group={c} depth={depth + 1} />
          ))}
        </>
      )}
    </div>
  );
}

function Empty() {
  return (
    <div className="rounded-2xl border border-dashed border-zinc-300 dark:border-zinc-800 p-10 text-center">
      <p className="text-sm font-semibold text-zinc-500">Nothing in this period</p>
      <p className="mt-1 text-xs text-zinc-400">
        Try a wider date range, or check that bills exist for these dates.
      </p>
    </div>
  );
}
