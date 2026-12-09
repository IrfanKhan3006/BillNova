'use client';

/**
 * General Ledger for one account (roadmap Phase 1).
 *
 * This is the drill-down every figure on the statements links to, and it is
 * where a disputed number gets settled: the opening balance, every movement in
 * the period with its voucher, and a running balance that has to arrive at the
 * closing figure.
 *
 * The opening figure is computed from the same lines as the movements rather
 * than stored anywhere, so it cannot drift away from them.
 */

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import SidebarLayout from '../../../components/SidebarLayout';
import FeatureGate from '../../../components/FeatureGate';
import { api } from '../../../lib/api';
import { downloadCsv } from '../../../lib/exportCsv';
import {
  NATURE_LABEL,
  amountOrBlank,
  currentFinancialYear,
  formatAmount,
  formatDate,
  formatRupees,
  isNotEnabledError,
  periodParams,
} from '../../../lib/accounting';
import { AlertTriangle, ArrowLeft, Download, RefreshCw } from 'lucide-react';

export default function GeneralLedgerPage() {
  // Next 16: route params in a client component come from the useParams hook,
  // not from a props promise.
  const params = useParams<{ code: string }>();
  const code = decodeURIComponent(String(params?.code ?? ''));

  const fy = currentFinancialYear();
  const [from, setFrom] = useState(fy.from);
  const [to, setTo] = useState(fy.to);
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notEnabled, setNotEnabled] = useState(false);

  const load = useCallback(async () => {
    if (!code) return;
    setLoading(true);
    setError(null);
    try {
      const result = await api.get(
        `/accounting/ledger/${encodeURIComponent(code)}`,
        periodParams(from, to),
      );
      setData(result);
      setNotEnabled(false);
    } catch (err) {
      if (isNotEnabledError(err)) {
        setNotEnabled(true);
      } else {
        setError(err instanceof Error ? err.message : 'Could not load this ledger');
      }
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [code, from, to]);

  useEffect(() => {
    load();
  }, [load]);

  const exportCsv = () => {
    if (!data) return;
    downloadCsv(
      `ledger_${code}_${from}_to_${to}.csv`,
      ['Date', 'Voucher', 'Number', 'Narration', 'Debit', 'Credit', 'Balance'],
      [
        ['', '', '', 'Opening balance', '', '', data.opening],
        ...data.rows.map((r: any) => [
          formatDate(r.date),
          r.voucherType,
          r.voucherNumber,
          r.narration ?? '',
          r.debit,
          r.credit,
          r.balance,
        ]),
        ['', '', '', 'Closing balance', data.totalDebit, data.totalCredit, data.closing],
      ],
    );
  };

  /**
   * Debit-positive internally; shown on the account's natural side.
   *
   * A creditor with a credit balance is normally spoken of as a positive
   * amount owed, not a negative asset, so the sign is flipped for liability,
   * equity and income accounts. `closingNatural` from the API already does
   * this — it is used rather than recomputed so the UI cannot disagree.
   */
  const naturalLabel = (natural: number) =>
    natural >= 0 ? 'Dr' : 'Cr';

  return (
    <SidebarLayout>
      <FeatureGate featureKey="accountingEnabled" featureName="Accounting">
        <div className="space-y-6">
          <div>
            <Link
              href="/accounting"
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-zinc-500 hover:text-purple-600 dark:hover:text-purple-400"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Back to statements
            </Link>
            <h1 className="mt-2 text-2xl font-bold tracking-tight">
              {data?.ledger?.name ?? code}
            </h1>
            {data?.ledger && (
              <p className="mt-1 text-sm text-zinc-500">
                <span className="font-mono">{data.ledger.code}</span>
                {' · '}
                {NATURE_LABEL[data.ledger.nature] ?? data.ledger.nature}
              </p>
            )}
          </div>

          {/* Period */}
          <div className="flex flex-wrap items-end gap-3 rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/50 p-4">
            <div>
              <label className="block text-[10px] font-bold uppercase tracking-wider text-zinc-500 mb-1">
                From
              </label>
              <input
                type="date"
                value={from}
                onChange={(e) => setFrom(e.target.value)}
                className="rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-2 text-sm"
              />
            </div>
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
            <button
              onClick={load}
              disabled={loading}
              className="flex items-center gap-2 rounded-lg border border-zinc-200 dark:border-zinc-700 px-3 py-2 text-xs font-semibold hover:bg-zinc-50 dark:hover:bg-zinc-800 transition disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
            {data && (
              <button
                onClick={exportCsv}
                className="ml-auto flex items-center gap-2 rounded-xl bg-purple-500 px-4 py-2 text-xs font-extrabold text-white hover:bg-purple-400 transition"
              >
                <Download className="h-3.5 w-3.5" />
                Export CSV
              </button>
            )}
          </div>

          {notEnabled ? (
            <div className="rounded-2xl border border-amber-200 dark:border-amber-900/40 bg-amber-50 dark:bg-amber-950/20 p-6 text-sm text-amber-900 dark:text-amber-200">
              Accounting is not switched on for this business yet.
            </div>
          ) : error ? (
            <div className="flex items-start gap-3 rounded-2xl border border-red-200 dark:border-red-900/40 bg-red-50 dark:bg-red-950/20 p-4 text-sm text-red-700 dark:text-red-300">
              <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
          ) : loading && !data ? (
            <div className="space-y-2">
              {[...Array(6)].map((_, i) => (
                <div key={i} className="h-10 animate-pulse rounded-lg bg-zinc-100 dark:bg-zinc-900" />
              ))}
            </div>
          ) : !data ? (
            <div className="rounded-2xl border border-dashed border-zinc-300 dark:border-zinc-800 p-10 text-center text-sm text-zinc-500">
              No ledger with the code <span className="font-mono">{code}</span> in this
              chart of accounts.
            </div>
          ) : (
            <>
              {/* Summary */}
              <div className="grid gap-3 sm:grid-cols-4">
                <Tile label="Opening" value={data.openingNatural} suffix={naturalLabel(data.openingNatural)} />
                <Tile label="Debits" value={data.totalDebit} />
                <Tile label="Credits" value={data.totalCredit} />
                <Tile
                  label="Closing"
                  value={data.closingNatural}
                  suffix={naturalLabel(data.closingNatural)}
                  strong
                />
              </div>

              <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/50 overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="bg-zinc-50 dark:bg-zinc-900 text-[10px] uppercase tracking-wider text-zinc-500">
                      <tr>
                        <th className="px-4 py-2.5 text-left font-bold">Date</th>
                        <th className="px-4 py-2.5 text-left font-bold">Voucher</th>
                        <th className="px-4 py-2.5 text-left font-bold">Narration</th>
                        <th className="px-4 py-2.5 text-right font-bold">Debit</th>
                        <th className="px-4 py-2.5 text-right font-bold">Credit</th>
                        <th className="px-4 py-2.5 text-right font-bold">Balance</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                      <tr className="bg-zinc-50/60 dark:bg-zinc-900/40 italic text-zinc-500">
                        <td className="px-4 py-2" colSpan={5}>
                          Opening balance
                        </td>
                        <td className="px-4 py-2 text-right font-mono tabular-nums">
                          {formatAmount(data.opening)}
                        </td>
                      </tr>
                      {!data.rows.length ? (
                        <tr>
                          <td colSpan={6} className="px-4 py-8 text-center text-xs text-zinc-500">
                            No movements in this period
                          </td>
                        </tr>
                      ) : (
                        data.rows.map((r: any) => (
                          <tr key={r.id} className="hover:bg-zinc-50 dark:hover:bg-zinc-900/60">
                            <td className="px-4 py-2.5 whitespace-nowrap font-mono text-xs text-zinc-500">
                              {formatDate(r.date)}
                            </td>
                            <td className="px-4 py-2.5 whitespace-nowrap text-xs">
                              <span className="font-semibold">{r.voucherNumber}</span>
                              <span className="ml-1.5 text-zinc-400">{r.voucherType}</span>
                              {r.isReversal && (
                                <span className="ml-1.5 rounded bg-amber-100 text-amber-700 dark:bg-amber-950/40 dark:text-amber-400 px-1.5 py-0.5 text-[9px] font-bold">
                                  REV
                                </span>
                              )}
                            </td>
                            <td className="px-4 py-2.5 text-xs text-zinc-500">
                              {r.narration ?? ''}
                            </td>
                            <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                              {amountOrBlank(r.debit)}
                            </td>
                            <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                              {amountOrBlank(r.credit)}
                            </td>
                            <td className="px-4 py-2.5 text-right font-mono tabular-nums text-zinc-500">
                              {formatAmount(r.balance)}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                    <tfoot className="border-t-2 border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 font-bold">
                      <tr>
                        <td className="px-4 py-3" colSpan={3}>
                          Closing balance
                        </td>
                        <td className="px-4 py-3 text-right font-mono tabular-nums">
                          {formatAmount(data.totalDebit)}
                        </td>
                        <td className="px-4 py-3 text-right font-mono tabular-nums">
                          {formatAmount(data.totalCredit)}
                        </td>
                        <td className="px-4 py-3 text-right font-mono tabular-nums">
                          {formatAmount(data.closing)}
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </div>

              <p className="text-xs text-zinc-500">
                Balances are shown debit-positive in the table. The tiles above show
                each figure on this account&apos;s natural side.
              </p>
            </>
          )}
        </div>
      </FeatureGate>
    </SidebarLayout>
  );
}

function Tile({
  label,
  value,
  suffix,
  strong,
}: {
  label: string;
  value: number;
  suffix?: string;
  strong?: boolean;
}) {
  return (
    <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/50 p-4">
      <p className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">{label}</p>
      <p
        className={`mt-1 font-mono tabular-nums ${
          strong ? 'text-xl font-extrabold' : 'text-lg font-semibold'
        }`}
      >
        {formatRupees(Math.abs(Number(value)))}
        {suffix && (
          <span className="ml-1.5 text-[10px] font-bold uppercase text-zinc-400">{suffix}</span>
        )}
      </p>
    </div>
  );
}
