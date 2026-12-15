'use client';

/**
 * Cost centres and budgets (roadmap Phase 3).
 *
 * A cost centre is a second dimension on the same journal: the P&L says what
 * was spent, a cost centre says which part of the business spent it. Nothing
 * here is a separate set of books -- every figure on this page is read back
 * out of the journal lines, which is why a centre's totals can never drift
 * from the Trial Balance.
 *
 * THE DESIGN RULE ON THIS PAGE: what is NOT tagged is stated as loudly as what
 * is. A cost-centre report showing 40,000 of costs against a P&L showing
 * 180,000 looks broken until you know the other 140,000 was simply never
 * tagged. So the untagged count is shown next to the totals, not buried.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import SidebarLayout from '../components/SidebarLayout';
import { api } from '../lib/api';
import { formatAmount, formatDate } from '../lib/accounting';

interface Centre {
  id: string;
  code: string;
  name: string;
  description?: string | null;
  parentId?: string | null;
  isActive: boolean;
  income: number;
  expense: number;
  net: number;
  lines: number;
}

interface PerformanceHead {
  ledgerCode: string;
  name: string;
  nature: string;
  amount: number;
}

interface PerformanceCentre {
  code: string;
  name: string;
  orphaned: boolean;
  income: number;
  expense: number;
  net: number;
  heads: PerformanceHead[];
}

interface Performance {
  period: { from: string | null; to: string | null };
  centres: PerformanceCentre[];
  totalIncome: number;
  totalExpense: number;
  untaggedLines: number;
  note: string;
}

interface BudgetRow {
  id: string;
  head: string;
  kind: 'LEDGER' | 'COST_CENTRE';
  code: string | null;
  periodStart: string;
  periodEnd: string;
  budgeted: number;
  spent: number;
  remaining: number;
  usedPct: number | null;
  elapsedPct: number;
  aheadOfPace: boolean;
  overspent: boolean;
}

interface Head {
  id: string;
  code: string;
  name: string;
  group: { code: string; name: string };
}

const TABS = [
  { id: 'centres', label: 'Cost centres' },
  { id: 'performance', label: 'Performance' },
  { id: 'budgets', label: 'Budgets' },
] as const;

type TabId = (typeof TABS)[number]['id'];

function financialYear() {
  const now = new Date();
  // India's year runs April to March, so January belongs to the year before.
  const startYear = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
  return {
    from: `${startYear}-04-01`,
    to: `${startYear + 1}-03-31`,
  };
}

export default function CostCentresPage() {
  const [tab, setTab] = useState<TabId>('centres');
  const [error, setError] = useState<string | null>(null);

  return (
    <SidebarLayout>
      <div className="p-4 sm:p-6 max-w-7xl mx-auto">
        <div className="mb-6">
          <h1 className="text-2xl font-semibold text-gray-900">
            Cost centres
          </h1>
          <p className="text-sm text-gray-500 mt-1">
            Which part of the business a cost belongs to — a branch, a project,
            a vehicle. Tagging is optional, and nothing here changes the P&amp;L.
          </p>
        </div>

        <div className="flex flex-wrap gap-2 mb-6 border-b border-gray-200">
          {TABS.map((t) => (
            <button
              key={t.id}
              onClick={() => {
                setError(null);
                setTab(t.id);
              }}
              className={`px-4 py-2 text-sm font-medium -mb-px border-b-2 ${
                tab === t.id
                  ? 'border-gray-900 text-gray-900'
                  : 'border-transparent text-gray-500 hover:text-gray-800'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {error && (
          <div className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
            {error}
          </div>
        )}

        {tab === 'centres' && <CentresTab onError={setError} />}
        {tab === 'performance' && <PerformanceTab onError={setError} />}
        {tab === 'budgets' && <BudgetsTab onError={setError} />}
      </div>
    </SidebarLayout>
  );
}

/* ─── Centres ─────────────────────────────────────────────────────────── */

function CentresTab({ onError }: { onError: (m: string | null) => void }) {
  const [rows, setRows] = useState<Centre[] | null>(null);
  const [includeInactive, setIncludeInactive] = useState(false);
  const [adding, setAdding] = useState(false);
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [parentId, setParentId] = useState('');
  const [description, setDescription] = useState('');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setRows(null);
    try {
      setRows(
        await api.get('/cost-centres', {
          ...(includeInactive ? { includeInactive: 'true' } : {}),
        }),
      );
    } catch (e: any) {
      onError(e?.message || 'Could not load cost centres.');
    }
  }, [includeInactive, onError]);

  useEffect(() => {
    load();
  }, [load]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    onError(null);
    if (!name.trim()) return onError('A cost centre needs a name.');
    setSaving(true);
    try {
      await api.post('/cost-centres', {
        name: name.trim(),
        ...(code.trim() ? { code: code.trim() } : {}),
        ...(parentId ? { parentId } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
      });
      setCode('');
      setName('');
      setParentId('');
      setDescription('');
      setAdding(false);
      load();
    } catch (e: any) {
      onError(e?.message || 'Could not add that cost centre.');
    } finally {
      setSaving(false);
    }
  };

  const retire = async (row: Centre) => {
    if (
      !window.confirm(
        `Retire ${row.name}?\n\nIt stops being offered on new entries. The ` +
          `${row.lines} journal lines already tagged ${row.code} keep that ` +
          `tag, so past reports still reproduce.`,
      )
    ) {
      return;
    }
    try {
      await api.delete(`/cost-centres/${row.id}`);
      load();
    } catch (e: any) {
      onError(e?.message || 'Could not retire that cost centre.');
    }
  };

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <label className="flex items-center gap-2 text-sm text-gray-600">
          <input
            type="checkbox"
            checked={includeInactive}
            onChange={(e) => setIncludeInactive(e.target.checked)}
          />
          Show retired centres
        </label>
        <button
          onClick={() => setAdding((a) => !a)}
          className="px-4 py-2 rounded-lg bg-gray-900 text-white text-sm font-medium hover:bg-gray-800"
        >
          {adding ? 'Close' : 'Add a cost centre'}
        </button>
      </div>

      {adding && (
        <form
          onSubmit={submit}
          className="mb-6 rounded-lg border border-gray-200 bg-white p-4 sm:p-6"
        >
          <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <Field label="Name">
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Nashik branch"
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
              />
            </Field>
            <Field
              label="Code"
              hint="Left blank, one is made from the name. Upper-cased."
            >
              <input
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="NASHIK"
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
              />
            </Field>
            <Field label="Sits under">
              <select
                value={parentId}
                onChange={(e) => setParentId(e.target.value)}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
              >
                <option value="">Nothing — a top-level centre</option>
                {(rows ?? [])
                  .filter((r) => r.isActive)
                  .map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name} ({r.code})
                    </option>
                  ))}
              </select>
            </Field>
            <Field label="Note">
              <input
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Optional"
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
              />
            </Field>
          </div>
          <p className="mt-4 text-xs text-gray-500">
            A code cannot be changed afterwards. Every entry ever tagged with
            it carries the code itself, so renaming the code would orphan them —
            the name can be changed freely.
          </p>
          <div className="mt-4 flex justify-end">
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 rounded-lg bg-gray-900 text-white text-sm font-medium hover:bg-gray-800 disabled:opacity-50"
            >
              {saving ? 'Saving…' : 'Add cost centre'}
            </button>
          </div>
        </form>
      )}

      {!rows && <p className="text-sm text-gray-500">Loading…</p>}

      {rows && rows.length === 0 && (
        <div className="rounded-lg border border-gray-200 bg-white px-4 py-10 text-center">
          <p className="text-sm text-gray-600">
            No cost centres yet. Add one and it becomes available on the
            expense form.
          </p>
        </div>
      )}

      {rows && rows.length > 0 && (
        <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
          <table className="min-w-full text-sm">
            <thead className="bg-gray-50 text-gray-600">
              <tr>
                <Th>Code</Th>
                <Th>Name</Th>
                <Th right>Income</Th>
                <Th right>Spent</Th>
                <Th right>Net</Th>
                <Th right>Lines</Th>
                <Th />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {rows.map((r) => (
                <tr key={r.id} className="hover:bg-gray-50">
                  <Td mono>{r.code}</Td>
                  <Td>
                    {r.name}
                    {!r.isActive && (
                      <span className="ml-2 text-xs text-gray-400">retired</span>
                    )}
                  </Td>
                  <Td right>{r.income ? formatAmount(r.income) : '—'}</Td>
                  <Td right>{r.expense ? formatAmount(r.expense) : '—'}</Td>
                  <Td right>
                    <span
                      className={
                        r.net < 0 ? 'text-amber-700' : 'text-emerald-700'
                      }
                    >
                      {formatAmount(r.net)}
                    </span>
                  </Td>
                  <Td right>{r.lines}</Td>
                  <Td>
                    {r.isActive && (
                      <button
                        onClick={() => retire(r)}
                        className="text-xs text-red-600 hover:underline"
                      >
                        Retire
                      </button>
                    )}
                  </Td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {rows && rows.length > 0 && (
        <p className="mt-3 text-xs text-gray-500">
          Net is income less expenditure — it counts only income and expense
          heads. Summing every tagged line would always give nil, because both
          sides of a tagged entry carry the same code.
        </p>
      )}
    </div>
  );
}

/* ─── Performance ─────────────────────────────────────────────────────── */

function PerformanceTab({ onError }: { onError: (m: string | null) => void }) {
  const fy = useMemo(financialYear, []);
  const [from, setFrom] = useState(fy.from);
  const [to, setTo] = useState(fy.to);
  const [data, setData] = useState<Performance | null>(null);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setData(null);
    try {
      setData(await api.get('/cost-centres/performance', { from, to }));
    } catch (e: any) {
      onError(e?.message || 'Could not load the performance report.');
    } finally {
      setLoading(false);
    }
  }, [from, to, onError]);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <div>
      <div className="flex flex-wrap items-end gap-3 mb-4">
        <Field label="From">
          <input
            type="date"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
            className="border border-gray-300 rounded-lg px-3 py-2 text-sm"
          />
        </Field>
        <Field label="To">
          <input
            type="date"
            value={to}
            onChange={(e) => setTo(e.target.value)}
            className="border border-gray-300 rounded-lg px-3 py-2 text-sm"
          />
        </Field>
      </div>

      {loading && <p className="text-sm text-gray-500">Loading…</p>}

      {data && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
            <Figure label="Centres with activity" value={String(data.centres.length)} />
            <Figure label="Income tagged" value={formatAmount(data.totalIncome)} />
            <Figure label="Spent tagged" value={formatAmount(data.totalExpense)} />
            <Figure
              label="Untagged lines"
              value={String(data.untaggedLines)}
              tone={data.untaggedLines > 0 ? 'warn' : undefined}
            />
          </div>

          <p className="mb-4 rounded-lg border border-gray-200 bg-gray-50 px-4 py-3 text-xs text-gray-600">
            {data.note}
          </p>

          {data.centres.length === 0 ? (
            <div className="rounded-lg border border-gray-200 bg-white px-4 py-10 text-center">
              <p className="text-sm text-gray-600">
                Nothing in this period carries a cost centre.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
              <table className="min-w-full text-sm">
                <thead className="bg-gray-50 text-gray-600">
                  <tr>
                    <Th>Centre</Th>
                    <Th right>Income</Th>
                    <Th right>Spent</Th>
                    <Th right>Net</Th>
                    <Th />
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {data.centres.map((c) => (
                    <React.Fragment key={c.code}>
                      <tr className="hover:bg-gray-50">
                        <Td>
                          {c.name}{' '}
                          <span className="text-xs text-gray-400">{c.code}</span>
                          {c.orphaned && (
                            <span
                              className="ml-2 text-xs text-amber-700"
                              title="Entries carry this code but no cost centre has it. Either it was deleted, or something wrote the column directly."
                            >
                              no centre behind this code
                            </span>
                          )}
                        </Td>
                        <Td right>{c.income ? formatAmount(c.income) : '—'}</Td>
                        <Td right>{c.expense ? formatAmount(c.expense) : '—'}</Td>
                        <Td right>
                          <span
                            className={
                              c.net < 0 ? 'text-amber-700' : 'text-emerald-700'
                            }
                          >
                            {formatAmount(c.net)}
                          </span>
                        </Td>
                        <Td>
                          <button
                            onClick={() =>
                              setOpen((o) => (o === c.code ? null : c.code))
                            }
                            className="text-xs text-gray-700 hover:underline"
                          >
                            {open === c.code ? 'Hide heads' : 'Heads'}
                          </button>
                        </Td>
                      </tr>
                      {open === c.code &&
                        c.heads.map((h) => (
                          <tr key={`${c.code}-${h.ledgerCode}`} className="bg-gray-50">
                            <Td>
                              <span className="pl-6 text-gray-600">{h.name}</span>
                            </Td>
                            <Td right>
                              {h.nature === 'INCOME' ? formatAmount(h.amount) : '—'}
                            </Td>
                            <Td right>
                              {h.nature === 'EXPENSE' ? formatAmount(h.amount) : '—'}
                            </Td>
                            <Td />
                            <Td />
                          </tr>
                        ))}
                    </React.Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/* ─── Budgets ─────────────────────────────────────────────────────────── */

function BudgetsTab({ onError }: { onError: (m: string | null) => void }) {
  const fy = useMemo(financialYear, []);
  const [data, setData] = useState<{ rows: BudgetRow[]; note: string } | null>(
    null,
  );
  const [loading, setLoading] = useState(false);
  const [adding, setAdding] = useState(false);

  const [against, setAgainst] = useState<'LEDGER' | 'COST_CENTRE'>('LEDGER');
  const [ledgerId, setLedgerId] = useState('');
  const [costCentreId, setCostCentreId] = useState('');
  const [periodStart, setPeriodStart] = useState(fy.from);
  const [periodEnd, setPeriodEnd] = useState(fy.to);
  const [amount, setAmount] = useState('');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);

  const [heads, setHeads] = useState<Head[]>([]);
  const [centres, setCentres] = useState<Centre[]>([]);

  const load = useCallback(async () => {
    setLoading(true);
    setData(null);
    try {
      setData(await api.get('/cost-centres/budgets'));
    } catch (e: any) {
      onError(e?.message || 'Could not load budgets.');
    } finally {
      setLoading(false);
    }
  }, [onError]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    api.get('/expenses/heads').then(setHeads).catch(() => setHeads([]));
    api.get('/cost-centres').then(setCentres).catch(() => setCentres([]));
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    onError(null);
    const value = Number(amount);
    if (!Number.isFinite(value) || value <= 0) {
      return onError('Enter a budget greater than zero.');
    }
    if (against === 'LEDGER' && !ledgerId) return onError('Pick the head.');
    if (against === 'COST_CENTRE' && !costCentreId) {
      return onError('Pick the cost centre.');
    }
    setSaving(true);
    try {
      await api.post('/cost-centres/budgets', {
        ...(against === 'LEDGER' ? { ledgerId } : { costCentreId }),
        periodStart,
        periodEnd,
        amount: value,
        ...(notes.trim() ? { notes: notes.trim() } : {}),
      });
      setAmount('');
      setNotes('');
      setAdding(false);
      load();
    } catch (e: any) {
      onError(e?.message || 'Could not set that budget.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      <div className="flex justify-end mb-4">
        <button
          onClick={() => setAdding((a) => !a)}
          className="px-4 py-2 rounded-lg bg-gray-900 text-white text-sm font-medium hover:bg-gray-800"
        >
          {adding ? 'Close' : 'Set a budget'}
        </button>
      </div>

      {adding && (
        <form
          onSubmit={submit}
          className="mb-6 rounded-lg border border-gray-200 bg-white p-4 sm:p-6"
        >
          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
            <Field label="Budget against">
              <select
                value={against}
                onChange={(e) =>
                  setAgainst(e.target.value as 'LEDGER' | 'COST_CENTRE')
                }
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
              >
                <option value="LEDGER">An expense head</option>
                <option value="COST_CENTRE">A cost centre</option>
              </select>
            </Field>

            {against === 'LEDGER' ? (
              <Field label="Head">
                <select
                  value={ledgerId}
                  onChange={(e) => setLedgerId(e.target.value)}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                >
                  <option value="">Choose…</option>
                  {heads.map((h) => (
                    <option key={h.id} value={h.id}>
                      {h.name}
                    </option>
                  ))}
                </select>
              </Field>
            ) : (
              <Field label="Cost centre">
                <select
                  value={costCentreId}
                  onChange={(e) => setCostCentreId(e.target.value)}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                >
                  <option value="">Choose…</option>
                  {centres.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.code})
                    </option>
                  ))}
                </select>
              </Field>
            )}

            <Field label="Amount for the period">
              <input
                type="number"
                step="0.01"
                min="0"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder="0.00"
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
              />
            </Field>

            <Field label="Period starts">
              <input
                type="date"
                value={periodStart}
                onChange={(e) => setPeriodStart(e.target.value)}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
              />
            </Field>
            <Field label="Period ends">
              <input
                type="date"
                value={periodEnd}
                onChange={(e) => setPeriodEnd(e.target.value)}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
              />
            </Field>
            <Field label="Note">
              <input
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Optional"
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
              />
            </Field>
          </div>

          <p className="mt-4 text-xs text-gray-500">
            A budget is per period, not a property of the head — “rent, 50,000 a
            month from April” is a range with an amount. Two budgets for the
            same head over overlapping dates are refused, because the figure to
            compare against would then be ambiguous.
          </p>

          <div className="mt-4 flex justify-end">
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 rounded-lg bg-gray-900 text-white text-sm font-medium hover:bg-gray-800 disabled:opacity-50"
            >
              {saving ? 'Saving…' : 'Set budget'}
            </button>
          </div>
        </form>
      )}

      {loading && <p className="text-sm text-gray-500">Loading…</p>}

      {data && data.rows.length === 0 && (
        <div className="rounded-lg border border-gray-200 bg-white px-4 py-10 text-center">
          <p className="text-sm text-gray-600">{data.note}</p>
        </div>
      )}

      {data && data.rows.length > 0 && (
        <>
          <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
            <table className="min-w-full text-sm">
              <thead className="bg-gray-50 text-gray-600">
                <tr>
                  <Th>Against</Th>
                  <Th>Period</Th>
                  <Th right>Budget</Th>
                  <Th right>Spent</Th>
                  <Th right>Left</Th>
                  <Th>Pace</Th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {data.rows.map((r) => (
                  <tr key={r.id} className="hover:bg-gray-50">
                    <Td>
                      {r.head}{' '}
                      <span className="text-xs text-gray-400">
                        {r.kind === 'LEDGER' ? 'head' : 'centre'}
                      </span>
                    </Td>
                    <Td>
                      {formatDate(r.periodStart)} – {formatDate(r.periodEnd)}
                    </Td>
                    <Td right>{formatAmount(r.budgeted)}</Td>
                    <Td right>{formatAmount(r.spent)}</Td>
                    <Td right>
                      <span
                        className={
                          r.remaining < 0 ? 'text-red-700' : 'text-gray-900'
                        }
                      >
                        {formatAmount(r.remaining)}
                      </span>
                    </Td>
                    <Td>
                      <div className="min-w-[10rem]">
                        <div className="h-1.5 w-full rounded bg-gray-100 overflow-hidden">
                          <div
                            className={`h-full ${
                              r.overspent
                                ? 'bg-red-500'
                                : r.aheadOfPace
                                  ? 'bg-amber-500'
                                  : 'bg-emerald-500'
                            }`}
                            style={{
                              width: `${Math.min(r.usedPct ?? 0, 100)}%`,
                            }}
                          />
                        </div>
                        <p className="mt-1 text-xs text-gray-500">
                          {r.usedPct === null
                            ? 'No budget to compare'
                            : `${r.usedPct}% spent, ${r.elapsedPct}% of the period gone`}
                        </p>
                        {r.overspent && (
                          <p className="text-xs text-red-700">Over budget</p>
                        )}
                        {!r.overspent && r.aheadOfPace && (
                          <p className="text-xs text-amber-700">
                            Ahead of pace
                          </p>
                        )}
                      </div>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-3 text-xs text-gray-500">{data.note}</p>
        </>
      )}
    </div>
  );
}

/* ─── Small shared pieces ─────────────────────────────────────────────── */

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="block">
      <span className="block text-xs font-medium text-gray-600 mb-1">
        {label}
      </span>
      {children}
      {hint && <span className="block text-xs text-gray-400 mt-1">{hint}</span>}
    </label>
  );
}

function Figure({
  label,
  value,
  tone,
}: {
  label: string;
  value: string;
  tone?: 'good' | 'warn';
}) {
  return (
    <div className="rounded-lg border border-gray-200 bg-white px-4 py-3">
      <p className="text-xs text-gray-500">{label}</p>
      <p
        className={`text-lg font-semibold mt-1 ${
          tone === 'warn'
            ? 'text-amber-700'
            : tone === 'good'
              ? 'text-emerald-700'
              : 'text-gray-900'
        }`}
      >
        {value}
      </p>
    </div>
  );
}

function Th({ children, right }: { children?: React.ReactNode; right?: boolean }) {
  return (
    <th
      className={`px-4 py-2 text-xs font-medium uppercase tracking-wide ${
        right ? 'text-right' : 'text-left'
      }`}
    >
      {children}
    </th>
  );
}

function Td({
  children,
  right,
  mono,
}: {
  children?: React.ReactNode;
  right?: boolean;
  mono?: boolean;
}) {
  return (
    <td
      className={`px-4 py-2 text-gray-800 ${right ? 'text-right' : ''} ${
        mono ? 'font-mono text-xs' : ''
      }`}
    >
      {children}
    </td>
  );
}
