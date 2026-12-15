'use client';

/**
 * Expenses — money spent running the business (roadmap Phase 3).
 *
 * THE DESIGN RULE ON THIS PAGE: the input-credit question is asked plainly and
 * its consequence is shown before saving.
 *
 * Section 17(5) blocks credit on cars, food, entertainment, membership fees
 * and works contracts. When credit is blocked the GST is not a receivable --
 * nobody refunds it -- so it becomes part of what the expense cost. Getting
 * that wrong overstates the claim in GSTR-3B table 4, which the department
 * reconciles against GSTR-2B, *and* understates the expense, which overstates
 * profit and the tax on it. One answer, two wrong returns.
 *
 * So the form does not hide it behind a checkbox default. It asks, with both
 * answers spelled out in rupees -- "₹1,800 you can claim" against "₹1,800 you
 * bear" -- because that difference should be visible here and not first
 * appear in a return three weeks later.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import SidebarLayout from '../components/SidebarLayout';
import { api } from '../lib/api';
import { downloadCsv } from '../lib/exportCsv';
import { formatAmount, formatDate } from '../lib/accounting';

interface Head {
  id: string;
  code: string;
  name: string;
  group: { code: string; name: string };
}

interface Expense {
  id: string;
  expenseNumber: string;
  date: string;
  amount: string | number;
  cgstAmount: string | number;
  sgstAmount: string | number;
  igstAmount: string | number;
  cessAmount: string | number;
  totalAmount: string | number;
  itcEligible: boolean;
  settlement: string;
  narration?: string | null;
  supplierInvoiceNumber?: string | null;
  costCentre?: string | null;
  ledger: { code: string; name: string };
  vendor?: { id: string; name: string; gstin?: string | null } | null;
}

interface CostCentre {
  id: string;
  code: string;
  name: string;
  isActive: boolean;
}

interface Vendor {
  id: string;
  name: string;
  gstin?: string | null;
}

const SETTLEMENTS = [
  { id: 'CASH', label: 'Paid in cash' },
  { id: 'BANK', label: 'Paid from bank' },
  { id: 'CREDIT', label: 'Not paid yet' },
];

/** The slabs an expense realistically carries. */
const RATES = [0, 5, 12, 18, 28];

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/**
 * Which slab an existing expense was saved at.
 *
 * The row stores amounts, not a rate, so the rate has to be read back out of
 * them to reopen the form showing what was entered. Derived rather than
 * stored because the amounts are the truth: a stored rate that disagreed with
 * them would be a second answer to the same question.
 */
function inferRate(e: Expense) {
  const netAmount = num(e.amount);
  const tax =
    num(e.cgstAmount) + num(e.sgstAmount) + num(e.igstAmount) + num(e.cessAmount);
  if (netAmount <= 0 || tax <= 0) return 0;
  const pct = (tax / netAmount) * 100;
  // Snapped to the nearest slab: 17.999% from rounded paise is 18%.
  return (
    RATES.find((r) => Math.abs(r - pct) < 0.51) ??
    Math.round(pct * 100) / 100
  );
}

function monthBounds() {
  const now = new Date();
  const from = new Date(now.getFullYear(), now.getMonth(), 1);
  const to = new Date(now.getFullYear(), now.getMonth() + 1, 0);
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  return { from: iso(from), to: iso(to) };
}

export default function ExpensesPage() {
  const bounds = useMemo(monthBounds, []);

  const [heads, setHeads] = useState<Head[]>([]);
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [rows, setRows] = useState<Expense[] | null>(null);
  const [from, setFrom] = useState(bounds.from);
  const [to, setTo] = useState(bounds.to);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [centres, setCentres] = useState<CostCentre[]>([]);
  /** The expense being corrected. Null means the form is recording a new one. */
  const [editing, setEditing] = useState<Expense | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    // Cleared before the request, not after: leaving the previous period's
    // rows on screen while the next loads reads as though they are the answer.
    setRows(null);
    try {
      setRows(await api.get('/expenses', { from, to }));
    } catch (e: any) {
      setError(e?.message || 'Could not load expenses.');
    } finally {
      setLoading(false);
    }
  }, [from, to]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    api.get('/expenses/heads').then(setHeads).catch(() => setHeads([]));
    api
      .get('/purchases/vendors')
      .then((v: any) => setVendors(Array.isArray(v) ? v : v?.vendors ?? []))
      .catch(() => setVendors([]));
    // Fed from the API rather than typed, because the API refuses a code it
    // does not know -- a free-text box here would produce refusals the user
    // could not have avoided.
    api
      .get('/cost-centres')
      .then((c: any) => setCentres(Array.isArray(c) ? c : c?.centres ?? []))
      .catch(() => setCentres([]));
  }, []);

  const totals = useMemo(() => {
    const list = rows ?? [];
    return {
      count: list.length,
      net: list.reduce((a, r) => a + num(r.amount), 0),
      claimable: list
        .filter((r) => r.itcEligible)
        .reduce(
          (a, r) =>
            a +
            num(r.cgstAmount) +
            num(r.sgstAmount) +
            num(r.igstAmount) +
            num(r.cessAmount),
          0,
        ),
      borne: list
        .filter((r) => !r.itcEligible)
        .reduce(
          (a, r) =>
            a +
            num(r.cgstAmount) +
            num(r.sgstAmount) +
            num(r.igstAmount) +
            num(r.cessAmount),
          0,
        ),
      total: list.reduce((a, r) => a + num(r.totalAmount), 0),
    };
  }, [rows]);

  const remove = async (row: Expense) => {
    if (
      !window.confirm(
        `Withdraw ${row.expenseNumber}?\n\nThe journal entry is reversed, not ` +
          `deleted — both stay in the books, so a past Trial Balance still ` +
          `reproduces.`,
      )
    ) {
      return;
    }
    try {
      await api.delete(`/expenses/${row.id}`);
      load();
    } catch (e: any) {
      setError(e?.message || 'Could not withdraw that expense.');
    }
  };

  const exportCsv = () => {
    if (!rows?.length) return;
    downloadCsv(
      `expenses-${from}-to-${to}.csv`,
      [
        'Number', 'Date', 'Head', 'Cost centre', 'Supplier', 'Supplier bill',
        'Net',
        'CGST', 'SGST', 'IGST', 'Cess', 'Total', 'Credit claimed', 'Settled',
      ],
      rows.map((r) => [
        r.expenseNumber,
        formatDate(r.date),
        r.ledger?.name ?? '',
        r.costCentre ?? '',
        r.vendor?.name ?? '',
        r.supplierInvoiceNumber ?? '',
        num(r.amount),
        num(r.cgstAmount),
        num(r.sgstAmount),
        num(r.igstAmount),
        num(r.cessAmount),
        num(r.totalAmount),
        r.itcEligible ? 'Yes' : 'No',
        r.settlement,
      ]),
    );
  };

  return (
    <SidebarLayout>
      <div className="p-4 sm:p-6 max-w-7xl mx-auto">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
          <div>
            <h1 className="text-2xl font-semibold text-gray-900">Expenses</h1>
            <p className="text-sm text-gray-500 mt-1">
              Rent, salaries, freight — what it costs to run the business, as
              opposed to the goods you buy to sell.
            </p>
          </div>
          <button
            onClick={() => {
              setEditing(null);
              setShowForm((s) => !s);
            }}
            className="px-4 py-2 rounded-lg bg-gray-900 text-white text-sm font-medium hover:bg-gray-800"
          >
            {showForm ? 'Close' : 'Record an expense'}
          </button>
        </div>

        {showForm && (
          <ExpenseForm
            // Keyed on the expense so switching which one is being corrected
            // rebuilds the form's state instead of keeping the last one's.
            key={editing?.id ?? 'new'}
            heads={heads}
            vendors={vendors}
            centres={centres}
            editing={editing}
            onSaved={(message) => {
              setShowForm(false);
              setEditing(null);
              setNotice(message ?? null);
              load();
            }}
          />
        )}

        {notice && (
          <div className="mb-4 rounded-lg border border-gray-200 bg-gray-50 px-4 py-3 text-sm text-gray-700 flex items-start justify-between gap-4">
            <span>{notice}</span>
            <button
              onClick={() => setNotice(null)}
              className="text-xs text-gray-500 hover:underline shrink-0"
            >
              Dismiss
            </button>
          </div>
        )}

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
          <button
            onClick={exportCsv}
            disabled={!rows?.length}
            className="px-3 py-2 rounded-lg border border-gray-300 text-sm disabled:opacity-40"
          >
            Export CSV
          </button>
        </div>

        {error && (
          <div className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
            {error}
          </div>
        )}

        <div className="grid grid-cols-2 lg:grid-cols-5 gap-3 mb-6">
          <Figure label="Expenses" value={String(totals.count)} />
          <Figure label="Net of tax" value={formatAmount(totals.net)} />
          <Figure
            label="GST you can claim"
            value={formatAmount(totals.claimable)}
            tone="good"
          />
          <Figure
            label="GST you bear"
            value={formatAmount(totals.borne)}
            tone={totals.borne > 0 ? 'warn' : undefined}
            hint="Credit blocked under s.17(5) — part of the cost, not a refund"
          />
          <Figure label="Total paid" value={formatAmount(totals.total)} />
        </div>

        {loading && <p className="text-sm text-gray-500">Loading…</p>}

        {!loading && rows && rows.length === 0 && (
          <div className="rounded-lg border border-gray-200 bg-white px-4 py-10 text-center">
            <p className="text-sm text-gray-600">
              No expenses in this period.
            </p>
          </div>
        )}

        {!loading && rows && rows.length > 0 && (
          <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
            <table className="min-w-full text-sm">
              <thead className="bg-gray-50 text-gray-600">
                <tr>
                  <Th>Number</Th>
                  <Th>Date</Th>
                  <Th>Head</Th>
                  <Th>Cost centre</Th>
                  <Th>Supplier</Th>
                  <Th right>Net</Th>
                  <Th right>GST</Th>
                  <Th right>Total</Th>
                  <Th>Credit</Th>
                  <Th>Settled</Th>
                  <Th />
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {rows.map((r) => {
                  const gst =
                    num(r.cgstAmount) +
                    num(r.sgstAmount) +
                    num(r.igstAmount) +
                    num(r.cessAmount);
                  return (
                    <tr key={r.id} className="hover:bg-gray-50">
                      <Td mono>{r.expenseNumber}</Td>
                      <Td>{formatDate(r.date)}</Td>
                      <Td>{r.ledger?.name}</Td>
                      <Td mono>{r.costCentre ?? '—'}</Td>
                      <Td>{r.vendor?.name ?? '—'}</Td>
                      <Td right>{formatAmount(num(r.amount))}</Td>
                      <Td right>{gst ? formatAmount(gst) : '—'}</Td>
                      <Td right>{formatAmount(num(r.totalAmount))}</Td>
                      <Td>
                        {gst === 0 ? (
                          <span className="text-gray-400">—</span>
                        ) : r.itcEligible ? (
                          <span className="text-emerald-700">Claimed</span>
                        ) : (
                          <span className="text-amber-700">Borne</span>
                        )}
                      </Td>
                      <Td>{r.settlement}</Td>
                      <Td>
                        <div className="flex items-center gap-3">
                          <button
                            onClick={() => {
                              setNotice(null);
                              setEditing(r);
                              setShowForm(true);
                              window.scrollTo({ top: 0, behavior: 'smooth' });
                            }}
                            className="text-xs text-gray-700 hover:underline"
                          >
                            Correct
                          </button>
                          <button
                            onClick={() => remove(r)}
                            className="text-xs text-red-600 hover:underline"
                          >
                            Withdraw
                          </button>
                        </div>
                      </Td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </SidebarLayout>
  );
}

function ExpenseForm({
  heads,
  vendors,
  centres,
  editing,
  onSaved,
}: {
  heads: Head[];
  vendors: Vendor[];
  centres: CostCentre[];
  /** The expense being corrected, or null when recording a new one. */
  editing?: Expense | null;
  onSaved: (message?: string) => void;
}) {
  const [ledgerCode, setLedgerCode] = useState(editing?.ledger.code ?? '');
  const [date, setDate] = useState(
    (editing?.date ?? new Date().toISOString()).slice(0, 10),
  );
  const [amount, setAmount] = useState(
    editing ? String(num(editing.amount)) : '',
  );
  const [taxRate, setTaxRate] = useState(
    editing ? inferRate(editing) : 0,
  );
  const [interState, setInterState] = useState(
    editing ? num(editing.igstAmount) > 0 : false,
  );
  const [itcEligible, setItcEligible] = useState<boolean | null>(
    editing ? editing.itcEligible : null,
  );
  const [settlement, setSettlement] = useState(editing?.settlement ?? 'BANK');
  const [vendorId, setVendorId] = useState(editing?.vendor?.id ?? '');
  const [supplierInvoiceNumber, setSupplierInvoiceNumber] = useState(
    editing?.supplierInvoiceNumber ?? '',
  );
  const [costCentre, setCostCentre] = useState(editing?.costCentre ?? '');
  const [narration, setNarration] = useState(editing?.narration ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const net = num(amount);
  const tax = Math.round(net * (taxRate / 100) * 100) / 100;
  const half = Math.round((tax / 2) * 100) / 100;

  const grouped = useMemo(() => {
    const byGroup: Record<string, Head[]> = {};
    for (const h of heads) {
      const key = h.group?.name ?? 'Other';
      (byGroup[key] ||= []).push(h);
    }
    return byGroup;
  }, [heads]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!ledgerCode) return setError('Pick the expense head.');
    if (net <= 0) return setError('Enter an amount greater than zero.');
    if (tax > 0 && itcEligible === null) {
      return setError(
        'Answer the input-credit question — it decides whether the GST is ' +
          'yours to claim or part of the cost, and it cannot be guessed.',
      );
    }

    setSaving(true);
    try {
      const body = {
        ledgerCode,
        date,
        amount: net,
        taxRate,
        ...(interState
          ? { igstAmount: tax }
          : { cgstAmount: half, sgstAmount: tax - half }),
        // With no GST there is nothing to claim, so the question is moot and
        // the API still needs a boolean.
        itcEligible: tax > 0 ? Boolean(itcEligible) : true,
        settlement,
        ...(vendorId ? { vendorId } : {}),
        ...(supplierInvoiceNumber
          ? { supplierInvoiceNumber }
          : {}),
        ...(narration ? { narration } : {}),
        // Sent even when blank on an edit, so clearing it clears it. On a
        // create a blank is simply absent.
        ...(editing ? { costCentre: costCentre || undefined } : costCentre ? { costCentre } : {}),
      };

      if (editing) {
        const saved: any = await api.patch(`/expenses/${editing.id}`, body);
        // The API says whether the entry was reversed and re-posted or left
        // alone. That is the part of a correction the user cannot see from
        // the register, so it is passed up rather than swallowed.
        onSaved(
          saved?.ledgerEffect
            ? `${editing.expenseNumber}: ${saved.ledgerEffect}`
            : `${editing.expenseNumber} was corrected.`,
        );
      } else {
        await api.post('/expenses', body);
        onSaved();
      }
    } catch (e: any) {
      setError(e?.message || 'Could not save that expense.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      onSubmit={submit}
      className="mb-6 rounded-lg border border-gray-200 bg-white p-4 sm:p-6"
    >
      <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
        <Field label="Expense head">
          <select
            value={ledgerCode}
            onChange={(e) => setLedgerCode(e.target.value)}
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
          >
            <option value="">Choose…</option>
            {Object.entries(grouped).map(([group, list]) => (
              <optgroup key={group} label={group}>
                {list.map((h) => (
                  <option key={h.id} value={h.code}>
                    {h.name}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </Field>

        <Field label="Date">
          <input
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
          />
        </Field>

        <Field label="Amount, before GST">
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

        <Field label="GST rate">
          <select
            value={taxRate}
            onChange={(e) => setTaxRate(Number(e.target.value))}
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
          >
            {RATES.map((r) => (
              <option key={r} value={r}>
                {r === 0 ? 'No GST' : `${r}%`}
              </option>
            ))}
          </select>
        </Field>

        <Field label="Supplier">
          <select
            value={vendorId}
            onChange={(e) => setVendorId(e.target.value)}
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
          >
            <option value="">None</option>
            {vendors.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
                {v.gstin ? ` · ${v.gstin}` : ''}
              </option>
            ))}
          </select>
        </Field>

        <Field label="How was it settled">
          <select
            value={settlement}
            onChange={(e) => setSettlement(e.target.value)}
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
          >
            {SETTLEMENTS.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </Field>

        {tax > 0 && (
          <>
            <Field label="Supplier’s bill number">
              <input
                value={supplierInvoiceNumber}
                onChange={(e) => setSupplierInvoiceNumber(e.target.value)}
                placeholder="As printed on their invoice"
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
              />
            </Field>
            <Field label="Supply">
              <select
                value={interState ? 'inter' : 'intra'}
                onChange={(e) => setInterState(e.target.value === 'inter')}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
              >
                <option value="intra">Within my state — CGST + SGST</option>
                <option value="inter">Another state — IGST</option>
              </select>
            </Field>
          </>
        )}

        {centres.length > 0 && (
          <Field label="Cost centre">
            <select
              value={costCentre}
              onChange={(e) => setCostCentre(e.target.value)}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
            >
              <option value="">Not allocated</option>
              {centres
                .filter((c) => c.isActive || c.code === costCentre)
                .map((c) => (
                  <option key={c.id} value={c.code}>
                    {c.name} ({c.code})
                    {c.isActive ? '' : ' · retired'}
                  </option>
                ))}
            </select>
          </Field>
        )}

        <Field label="Note">
          <input
            value={narration}
            onChange={(e) => setNarration(e.target.value)}
            placeholder="Optional"
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
          />
        </Field>
      </div>

      {tax > 0 && (
        <div className="mt-5 rounded-lg border border-gray-200 bg-gray-50 p-4">
          <p className="text-sm font-medium text-gray-900">
            Can you claim the {formatAmount(tax)} GST on this?
          </p>
          <p className="text-xs text-gray-600 mt-1">
            Credit is blocked on motor cars, food and drink, client
            entertainment, membership fees and works contracts (s.17(5)). When
            it is blocked the GST is not refunded — it becomes part of what the
            expense cost.
          </p>
          <div className="mt-3 grid sm:grid-cols-2 gap-3">
            <Choice
              selected={itcEligible === true}
              onClick={() => setItcEligible(true)}
              title="Yes, claim it"
              detail={`${formatAmount(net)} to ${
                ledgerCode || 'the head'
              }, ${formatAmount(tax)} to input GST`}
            />
            <Choice
              selected={itcEligible === false}
              onClick={() => setItcEligible(false)}
              title="No, it is blocked"
              detail={`${formatAmount(
                net + tax,
              )} to the head, nothing to input GST`}
            />
          </div>
        </div>
      )}

      {editing && (
        <p className="mt-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
          Correcting {editing.expenseNumber}. The original journal entry is
          reversed and a new one posted — both stay in the books, so a Trial
          Balance printed before today still reproduces. If nothing the
          accounts care about changed, nothing is posted at all.
        </p>
      )}

      {error && (
        <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          {error}
        </div>
      )}

      <div className="mt-5 flex items-center justify-between gap-3">
        <p className="text-sm text-gray-600">
          Total{' '}
          <span className="font-semibold text-gray-900">
            {formatAmount(net + tax)}
          </span>
        </p>
        <button
          type="submit"
          disabled={saving}
          className="px-4 py-2 rounded-lg bg-gray-900 text-white text-sm font-medium hover:bg-gray-800 disabled:opacity-50"
        >
          {saving
            ? 'Saving…'
            : editing
              ? 'Correct expense'
              : 'Record expense'}
        </button>
      </div>
    </form>
  );
}

function Choice({
  selected,
  onClick,
  title,
  detail,
}: {
  selected: boolean;
  onClick: () => void;
  title: string;
  detail: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`text-left rounded-lg border px-3 py-2 transition ${
        selected
          ? 'border-gray-900 bg-white ring-1 ring-gray-900'
          : 'border-gray-300 bg-white hover:border-gray-400'
      }`}
    >
      <span className="block text-sm font-medium text-gray-900">{title}</span>
      <span className="block text-xs text-gray-600 mt-0.5">{detail}</span>
    </button>
  );
}

function Field({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <label className="block">
      <span className="block text-xs font-medium text-gray-600 mb-1">
        {label}
      </span>
      {children}
    </label>
  );
}

function Figure({
  label,
  value,
  tone,
  hint,
}: {
  label: string;
  value: string;
  tone?: 'good' | 'warn';
  hint?: string;
}) {
  const color =
    tone === 'good'
      ? 'text-emerald-700'
      : tone === 'warn'
        ? 'text-amber-700'
        : 'text-gray-900';
  return (
    <div className="rounded-lg border border-gray-200 bg-white px-4 py-3">
      <p className="text-xs text-gray-500">{label}</p>
      <p className={`text-lg font-semibold mt-0.5 ${color}`}>{value}</p>
      {hint && <p className="text-[11px] text-gray-500 mt-1">{hint}</p>}
    </div>
  );
}

function Th({
  children,
  right,
}: {
  children?: React.ReactNode;
  right?: boolean;
}) {
  return (
    <th
      className={`px-3 py-2 text-xs font-medium uppercase tracking-wide ${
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
      className={`px-3 py-2 text-gray-800 ${right ? 'text-right' : ''} ${
        mono ? 'font-mono text-xs' : ''
      }`}
    >
      {children}
    </td>
  );
}
