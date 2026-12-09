'use client';

/**
 * Manual vouchers (roadmap Phase 1).
 *
 * Four types can be raised by hand — Journal, Contra, Receipt, Payment. A
 * sale, purchase, credit note or debit note posts its own entry from its
 * document and cannot be entered here.
 *
 * Two things about the design are deliberate:
 *
 * 1. The form will not submit unless debits equal credits to the paisa. The
 *    engine refuses an unbalanced entry anyway, inside the same transaction as
 *    the write, so this is not the safety net — it is there so the user finds
 *    out while they are still looking at the figures instead of after a failed
 *    save.
 * 2. There is no edit. A posted voucher is corrected by reversing it, which is
 *    what keeps the audit trail honest and is why the Day Book shows reversals
 *    rather than hiding them.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import SidebarLayout from '../../components/SidebarLayout';
import FeatureGate from '../../components/FeatureGate';
import { api } from '../../lib/api';
import {
  MANUAL_VOUCHER_TYPES,
  type LedgerOption,
  type ManualVoucherType,
  VOUCHER_TYPE_HELP,
  formatAmount,
  formatDate,
  formatRupees,
  isNotEnabledError,
} from '../../lib/accounting';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Loader2,
  Plus,
  Trash2,
  Undo2,
} from 'lucide-react';

interface Line {
  ledgerCode: string;
  side: 'DEBIT' | 'CREDIT';
  amount: string;
  narration: string;
}

const blankLine = (side: 'DEBIT' | 'CREDIT' = 'DEBIT'): Line => ({
  ledgerCode: '',
  side,
  amount: '',
  narration: '',
});

/** Paisa-exact comparison on integers, so 0.1 + 0.2 cannot bite. */
const toPaise = (v: string) => Math.round((Number(v) || 0) * 100);

export default function VouchersPage() {
  const today = new Date().toISOString().slice(0, 10);

  const [ledgers, setLedgers] = useState<LedgerOption[]>([]);
  const [type, setType] = useState<ManualVoucherType>('JOURNAL');
  const [date, setDate] = useState(today);
  const [narration, setNarration] = useState('');
  const [lines, setLines] = useState<Line[]>([blankLine('DEBIT'), blankLine('CREDIT')]);

  const [recent, setRecent] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [notEnabled, setNotEnabled] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [ls, book] = await Promise.all([
        api.get('/accounting/ledgers'),
        api.get('/accounting/day-book', { limit: '25' }),
      ]);
      setLedgers(ls ?? []);
      setRecent((book?.entries ?? []).filter((e: any) => e.isManual));
      setNotEnabled(false);
    } catch (err) {
      if (isNotEnabledError(err)) {
        setNotEnabled(true);
      } else {
        setError(err instanceof Error ? err.message : 'Could not load the chart of accounts');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  // ── balance ───────────────────────────────────────────────────────────────
  const { debitPaise, creditPaise, balanced, hasAmounts } = useMemo(() => {
    const d = lines
      .filter((l) => l.side === 'DEBIT')
      .reduce((a, l) => a + toPaise(l.amount), 0);
    const c = lines
      .filter((l) => l.side === 'CREDIT')
      .reduce((a, l) => a + toPaise(l.amount), 0);
    return {
      debitPaise: d,
      creditPaise: c,
      balanced: d === c && d > 0,
      hasAmounts: d > 0 || c > 0,
    };
  }, [lines]);

  const usableLines = lines.filter((l) => l.ledgerCode && toPaise(l.amount) > 0);
  const canSave = balanced && usableLines.length >= 2 && !saving;

  const setLine = (i: number, patch: Partial<Line>) =>
    setLines((prev) => prev.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));

  const submit = async () => {
    setError(null);
    setSuccess(null);
    setSaving(true);
    try {
      const created = await api.post('/accounting/vouchers', {
        type,
        date,
        narration: narration || undefined,
        lines: usableLines.map((l) => ({
          ledgerCode: l.ledgerCode,
          side: l.side,
          amount: Number(l.amount),
          narration: l.narration || undefined,
        })),
      });
      setSuccess(
        `${type} voucher ${created?.voucher?.number ?? ''} posted for ${formatRupees(
          debitPaise / 100,
        )}.`.replace('  ', ' '),
      );
      setLines([blankLine('DEBIT'), blankLine('CREDIT')]);
      setNarration('');
      loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not post this voucher');
    } finally {
      setSaving(false);
    }
  };

  const reverse = async (id: string, number: string) => {
    if (
      !window.confirm(
        `Reverse voucher ${number}?\n\nThis does not delete it. A second, opposite entry is posted, and both stay in the Day Book.`,
      )
    ) {
      return;
    }
    setError(null);
    setSuccess(null);
    try {
      await api.post(`/accounting/vouchers/${id}/reverse`, {});
      setSuccess(`Voucher ${number} reversed.`);
      loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not reverse this voucher');
    }
  };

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
            <h1 className="mt-2 text-2xl font-bold tracking-tight">Vouchers</h1>
            <p className="mt-1 text-sm text-zinc-500">
              Entries you make by hand. Bills, purchases and notes post their own
              automatically.
            </p>
          </div>

          {notEnabled && (
            <div className="rounded-2xl border border-amber-200 dark:border-amber-900/40 bg-amber-50 dark:bg-amber-950/20 p-6 text-sm text-amber-900 dark:text-amber-200">
              Accounting is not switched on for this business yet.
            </div>
          )}

          {!notEnabled && (
            <>
              {success && (
                <div className="flex items-start gap-3 rounded-2xl border border-emerald-200 dark:border-emerald-900/40 bg-emerald-50 dark:bg-emerald-950/20 p-4 text-sm text-emerald-800 dark:text-emerald-300">
                  <CheckCircle2 className="h-4 w-4 mt-0.5 shrink-0" />
                  <span>{success}</span>
                </div>
              )}
              {error && (
                <div className="flex items-start gap-3 rounded-2xl border border-red-200 dark:border-red-900/40 bg-red-50 dark:bg-red-950/20 p-4 text-sm text-red-700 dark:text-red-300">
                  <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
                  <span>{error}</span>
                </div>
              )}

              {/* Type */}
              <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/50 p-4">
                <label className="block text-[10px] font-bold uppercase tracking-wider text-zinc-500 mb-2">
                  Voucher type
                </label>
                <div className="flex flex-wrap gap-2">
                  {MANUAL_VOUCHER_TYPES.map((t) => (
                    <button
                      key={t}
                      onClick={() => setType(t)}
                      className={`rounded-xl border px-4 py-2 text-xs font-bold transition ${
                        type === t
                          ? 'border-purple-500 bg-purple-500 text-white'
                          : 'border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800'
                      }`}
                    >
                      {t}
                    </button>
                  ))}
                </div>
                <p className="mt-2 text-xs text-zinc-500">{VOUCHER_TYPE_HELP[type]}</p>
              </div>

              {/* Form */}
              <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/50 p-4 space-y-4">
                <div className="grid gap-3 sm:grid-cols-3">
                  <div>
                    <label className="block text-[10px] font-bold uppercase tracking-wider text-zinc-500 mb-1">
                      Date
                    </label>
                    <input
                      type="date"
                      value={date}
                      onChange={(e) => setDate(e.target.value)}
                      className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-2 text-sm"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-[10px] font-bold uppercase tracking-wider text-zinc-500 mb-1">
                      Narration
                    </label>
                    <input
                      value={narration}
                      onChange={(e) => setNarration(e.target.value)}
                      placeholder="Why this entry exists — your accountant will read this"
                      className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-2 text-sm"
                    />
                  </div>
                </div>

                {/* Lines */}
                <div className="space-y-2">
                  <div className="hidden sm:grid grid-cols-12 gap-2 px-1 text-[10px] font-bold uppercase tracking-wider text-zinc-500">
                    <span className="col-span-5">Ledger</span>
                    <span className="col-span-2">Dr / Cr</span>
                    <span className="col-span-2 text-right">Amount</span>
                    <span className="col-span-3">Line note</span>
                  </div>

                  {lines.map((line, i) => (
                    <div key={i} className="grid grid-cols-12 gap-2 items-center">
                      <select
                        value={line.ledgerCode}
                        onChange={(e) => setLine(i, { ledgerCode: e.target.value })}
                        className="col-span-12 sm:col-span-5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-2 text-sm"
                        disabled={loading}
                      >
                        <option value="">
                          {loading ? 'Loading accounts…' : 'Choose an account…'}
                        </option>
                        {ledgers.map((l) => (
                          <option key={l.code} value={l.code}>
                            {l.name} ({l.group.name})
                          </option>
                        ))}
                      </select>

                      <div className="col-span-5 sm:col-span-2 flex rounded-lg border border-zinc-200 dark:border-zinc-700 overflow-hidden">
                        {(['DEBIT', 'CREDIT'] as const).map((s) => (
                          <button
                            key={s}
                            onClick={() => setLine(i, { side: s })}
                            className={`flex-1 px-2 py-2 text-[11px] font-bold transition ${
                              line.side === s
                                ? s === 'DEBIT'
                                  ? 'bg-sky-500 text-white'
                                  : 'bg-amber-500 text-white'
                                : 'hover:bg-zinc-50 dark:hover:bg-zinc-800'
                            }`}
                          >
                            {s === 'DEBIT' ? 'Dr' : 'Cr'}
                          </button>
                        ))}
                      </div>

                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={line.amount}
                        onChange={(e) => setLine(i, { amount: e.target.value })}
                        placeholder="0.00"
                        className="col-span-5 sm:col-span-2 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-2 text-sm text-right font-mono tabular-nums"
                      />

                      <input
                        value={line.narration}
                        onChange={(e) => setLine(i, { narration: e.target.value })}
                        placeholder="optional"
                        className="col-span-10 sm:col-span-2 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-2 text-sm"
                      />

                      <button
                        onClick={() => setLines((p) => p.filter((_, idx) => idx !== i))}
                        disabled={lines.length <= 2}
                        title={lines.length <= 2 ? 'An entry needs at least two lines' : 'Remove line'}
                        className="col-span-2 sm:col-span-1 flex justify-center rounded-lg p-2 text-zinc-400 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-950/20 transition disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-zinc-400"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  ))}

                  <button
                    onClick={() => setLines((p) => [...p, blankLine()])}
                    className="flex items-center gap-1.5 rounded-lg border border-dashed border-zinc-300 dark:border-zinc-700 px-3 py-2 text-xs font-semibold text-zinc-500 hover:bg-zinc-50 dark:hover:bg-zinc-800 transition"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Add line
                  </button>
                </div>

                {/* Balance */}
                <div
                  className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border p-3 ${
                    !hasAmounts
                      ? 'border-zinc-200 dark:border-zinc-800'
                      : balanced
                        ? 'border-emerald-300 dark:border-emerald-900/50 bg-emerald-50 dark:bg-emerald-950/20'
                        : 'border-amber-300 dark:border-amber-900/50 bg-amber-50 dark:bg-amber-950/20'
                  }`}
                >
                  <div className="flex gap-6 text-sm">
                    <span>
                      <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">
                        Debit
                      </span>
                      <br />
                      <span className="font-mono tabular-nums font-semibold">
                        {formatAmount(debitPaise / 100)}
                      </span>
                    </span>
                    <span>
                      <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">
                        Credit
                      </span>
                      <br />
                      <span className="font-mono tabular-nums font-semibold">
                        {formatAmount(creditPaise / 100)}
                      </span>
                    </span>
                    {hasAmounts && !balanced && (
                      <span>
                        <span className="text-[10px] font-bold uppercase tracking-wider text-amber-700 dark:text-amber-500">
                          Difference
                        </span>
                        <br />
                        <span className="font-mono tabular-nums font-bold text-amber-700 dark:text-amber-400">
                          {formatAmount(Math.abs(debitPaise - creditPaise) / 100)}
                        </span>
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-3">
                    {hasAmounts && (
                      <span
                        className={`text-xs font-bold ${
                          balanced
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : 'text-amber-700 dark:text-amber-400'
                        }`}
                      >
                        {balanced ? 'Balanced' : 'Debits must equal credits'}
                      </span>
                    )}
                    <button
                      onClick={submit}
                      disabled={!canSave}
                      className="flex items-center gap-2 rounded-xl bg-purple-500 px-5 py-2.5 text-xs font-extrabold text-white hover:bg-purple-400 transition disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      Post voucher
                    </button>
                  </div>
                </div>
              </div>

              {/* Recent manual vouchers */}
              <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/50 overflow-hidden">
                <div className="border-b border-zinc-200 dark:border-zinc-800 px-4 py-3">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-500">
                    Recent manual vouchers
                  </h3>
                </div>
                {loading ? (
                  <div className="p-4 space-y-2">
                    {[...Array(3)].map((_, i) => (
                      <div key={i} className="h-8 animate-pulse rounded bg-zinc-100 dark:bg-zinc-900" />
                    ))}
                  </div>
                ) : !recent.length ? (
                  <p className="px-4 py-8 text-center text-xs text-zinc-500">
                    No manual vouchers yet.
                  </p>
                ) : (
                  <div className="divide-y divide-zinc-100 dark:divide-zinc-800">
                    {recent.map((e) => (
                      <div key={e.id} className="flex flex-wrap items-center gap-2 px-4 py-3 text-xs">
                        <span className="font-mono text-zinc-500">{formatDate(e.date)}</span>
                        <span className="rounded bg-zinc-100 dark:bg-zinc-800 px-1.5 py-0.5 font-bold uppercase tracking-wider text-[10px]">
                          {e.voucherType}
                        </span>
                        <span className="font-semibold">{e.voucherNumber}</span>
                        {e.isReversal && (
                          <span className="rounded bg-amber-100 text-amber-700 dark:bg-amber-950/40 dark:text-amber-400 px-1.5 py-0.5 text-[10px] font-bold">
                            REVERSAL
                          </span>
                        )}
                        {e.superseded && (
                          <span className="rounded bg-zinc-200 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400 px-1.5 py-0.5 text-[10px] font-bold">
                            REVERSED
                          </span>
                        )}
                        {e.narration && (
                          <span className="italic text-zinc-500 truncate max-w-xs">
                            {e.narration}
                          </span>
                        )}
                        <span className="ml-auto font-mono tabular-nums font-semibold">
                          {formatRupees(e.totalDebit)}
                        </span>
                        {!e.isReversal && !e.superseded && (
                          <button
                            onClick={() => reverse(e.id, e.voucherNumber)}
                            className="flex items-center gap-1 rounded-lg border border-zinc-200 dark:border-zinc-700 px-2 py-1 text-[10px] font-bold text-zinc-600 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800 transition"
                          >
                            <Undo2 className="h-3 w-3" />
                            Reverse
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <p className="text-xs text-zinc-500 leading-relaxed">
                A posted voucher is never edited or deleted. To correct one, reverse it
                and raise a fresh entry — both stay visible in the Day Book, which is
                what makes the books auditable.
              </p>
            </>
          )}
        </div>
      </FeatureGate>
    </SidebarLayout>
  );
}
