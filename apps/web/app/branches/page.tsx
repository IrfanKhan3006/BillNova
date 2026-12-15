'use client';

/**
 * Branches (roadmap Phase 4).
 *
 * A branch here is a dimension, not a second set of books. Two shops under one
 * GSTIN file one return and have one Trial Balance, so this page never shows a
 * branch balance sheet — what it shows is the numbering, the address on the
 * bill, and a link through to the cost-centre report, which is where branch
 * profitability actually lives.
 *
 * THE DESIGN RULE ON THIS PAGE: say what is permanent before it is permanent.
 * A branch code goes on every bill number it ever issues, so the form says so
 * while it is still a choice, rather than the API saying so afterwards.
 */

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import SidebarLayout from '../components/SidebarLayout';
import { api } from '../lib/api';
import { formatAmount } from '../lib/accounting';

interface Series {
  documentType: string;
  prefix: string;
  nextNumber: number;
}

interface Branch {
  id: string;
  code: string;
  name: string;
  address?: string | null;
  phone?: string | null;
  stateCode?: string | null;
  costCentreCode?: string | null;
  warehouseId?: string | null;
  warehouse?: { id: string; name: string } | null;
  isDefault: boolean;
  isActive: boolean;
  deletedAt?: string | null;
  series: Series[];
  invoiceCount: number;
  billed: number;
}

interface Warehouse {
  id: string;
  name: string;
}

export default function BranchesPage() {
  const [rows, setRows] = useState<Branch[] | null>(null);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [includeClosed, setIncludeClosed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Branch | null>(null);

  const load = useCallback(async () => {
    setRows(null);
    try {
      setRows(
        await api.get('/branches', {
          ...(includeClosed ? { includeInactive: 'true' } : {}),
        }),
      );
    } catch (e: any) {
      setError(e?.message || 'Could not load branches.');
    }
  }, [includeClosed]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    // Godowns, so a branch can be pointed at the stock it actually sells from.
    // Failure is not surfaced: a business with inventory switched off has none,
    // and an empty list reads correctly on its own.
    api
      .get('/stock/warehouses')
      .then((w: any) => setWarehouses(Array.isArray(w) ? w : w?.warehouses ?? []))
      .catch(() => setWarehouses([]));
  }, []);

  const act = async (fn: () => Promise<any>, done: string) => {
    setError(null);
    setNotice(null);
    try {
      await fn();
      setNotice(done);
      load();
    } catch (e: any) {
      setError(e?.message || 'That did not work.');
    }
  };

  const close = (row: Branch) =>
    window.confirm(
      `Close ${row.name}?\n\nNo new bills can be raised there. The ` +
        `${row.invoiceCount} already numbered ${row.code}-… keep that number ` +
        'and stay attributed to this branch, so past reports still reproduce. ' +
        'It can be reopened, and its numbering carries on where it stopped.',
    ) && act(() => api.delete(`/branches/${row.id}`), `${row.name} is closed.`);

  return (
    <SidebarLayout>
      <div className="p-4 sm:p-6 max-w-7xl mx-auto">
        <div className="mb-6">
          <h1 className="text-2xl font-semibold text-gray-900">Branches</h1>
          <p className="text-sm text-gray-500 mt-1">
            Your other shops, under the same GST registration. Each one numbers
            its own bills and prints its own address — the books stay single.
          </p>
        </div>

        <div className="mb-6 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900">
          A branch is not a separate business. These shops share one GSTIN, file
          one GSTR-1 between them and have one Trial Balance. A shop in{' '}
          <strong>another state</strong> is a separate registration, so add that
          as a second business instead — one login can hold both.
        </div>

        {error && (
          <div className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
            {error}
          </div>
        )}
        {notice && (
          <div className="mb-4 rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800">
            {notice}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <label className="flex items-center gap-2 text-sm text-gray-600">
            <input
              type="checkbox"
              checked={includeClosed}
              onChange={(e) => setIncludeClosed(e.target.checked)}
            />
            Show closed branches
          </label>
          <button
            onClick={() => {
              setEditing(null);
              setAdding((a) => !a);
            }}
            className="px-4 py-2 rounded-lg bg-gray-900 text-white text-sm font-medium hover:bg-gray-800"
          >
            {adding ? 'Close' : 'Add a branch'}
          </button>
        </div>

        {(adding || editing) && (
          <BranchForm
            key={editing?.id ?? 'new'}
            editing={editing}
            warehouses={warehouses}
            onCancel={() => {
              setAdding(false);
              setEditing(null);
            }}
            onSaved={(message) => {
              setAdding(false);
              setEditing(null);
              setNotice(message);
              setError(null);
              load();
            }}
            onError={setError}
          />
        )}

        {rows === null ? (
          <p className="text-sm text-gray-500">Loading…</p>
        ) : rows.length === 0 ? (
          <div className="rounded-lg border border-gray-200 bg-white p-8 text-center">
            <p className="text-sm text-gray-600">
              No branches yet. One shop needs none — bills simply number{' '}
              <span className="font-mono">INV-00001</span> as they do today.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {rows.map((row) => (
              <div
                key={row.id}
                className={`rounded-lg border bg-white p-4 sm:p-5 ${
                  row.isActive ? 'border-gray-200' : 'border-gray-200 opacity-70'
                }`}
              >
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <h2 className="text-lg font-medium text-gray-900">
                        {row.name}
                      </h2>
                      <span className="px-2 py-0.5 rounded bg-gray-100 text-gray-700 text-xs font-mono">
                        {row.code}
                      </span>
                      {row.isDefault && (
                        <span className="px-2 py-0.5 rounded bg-green-100 text-green-800 text-xs">
                          Default
                        </span>
                      )}
                      {!row.isActive && (
                        <span className="px-2 py-0.5 rounded bg-gray-200 text-gray-600 text-xs">
                          Closed
                        </span>
                      )}
                    </div>
                    {row.address && (
                      <p className="text-sm text-gray-600 mt-1">{row.address}</p>
                    )}
                    {row.phone && (
                      <p className="text-sm text-gray-500">{row.phone}</p>
                    )}
                    <p className="text-xs text-gray-500 mt-2">
                      Stock leaves{' '}
                      {row.warehouse ? (
                        <strong>{row.warehouse.name}</strong>
                      ) : (
                        'whichever godown each line names'
                      )}
                    </p>
                  </div>

                  <div className="text-right">
                    <p className="text-xs text-gray-500">Billed here</p>
                    <p className="text-lg font-semibold text-gray-900">
                      {formatAmount(row.billed)}
                    </p>
                    <p className="text-xs text-gray-500">
                      {row.invoiceCount} bill{row.invoiceCount === 1 ? '' : 's'}
                    </p>
                  </div>
                </div>

                <div className="mt-4 flex flex-wrap gap-x-6 gap-y-1 text-xs text-gray-600 border-t border-gray-100 pt-3">
                  {row.series.length === 0 ? (
                    <span className="text-amber-700">
                      No number series — bills cannot be raised here.
                    </span>
                  ) : (
                    row.series
                      .slice()
                      .sort((a, b) => a.documentType.localeCompare(b.documentType))
                      .map((s) => (
                        <span key={s.documentType}>
                          {s.documentType === 'ADVANCE' ? 'Advance' : 'Tax bill'}:{' '}
                          <span className="font-mono">
                            {s.prefix}-{String(s.nextNumber).padStart(5, '0')}
                          </span>{' '}
                          next
                        </span>
                      ))
                  )}
                </div>

                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {row.isActive ? (
                    <>
                      <button
                        onClick={() => {
                          setAdding(false);
                          setEditing(row);
                        }}
                        className="px-3 py-1.5 rounded-lg border border-gray-300 text-sm text-gray-700 hover:bg-gray-50"
                      >
                        Edit
                      </button>
                      {!row.isDefault && (
                        <button
                          onClick={() =>
                            act(
                              () => api.patch(`/branches/${row.id}/default`),
                              `New bills now default to ${row.name}.`,
                            )
                          }
                          className="px-3 py-1.5 rounded-lg border border-gray-300 text-sm text-gray-700 hover:bg-gray-50"
                        >
                          Make default
                        </button>
                      )}
                      <button
                        onClick={() => close(row)}
                        className="px-3 py-1.5 rounded-lg border border-red-200 text-sm text-red-700 hover:bg-red-50"
                      >
                        Close branch
                      </button>
                    </>
                  ) : (
                    <button
                      onClick={() =>
                        act(
                          () => api.post(`/branches/${row.id}/reopen`),
                          `${row.name} is open again, numbering from where it stopped.`,
                        )
                      }
                      className="px-3 py-1.5 rounded-lg border border-gray-300 text-sm text-gray-700 hover:bg-gray-50"
                    >
                      Reopen
                    </button>
                  )}
                  {row.costCentreCode && (
                    <Link
                      href="/cost-centres"
                      className="ml-auto text-sm text-blue-700 hover:underline"
                    >
                      What this branch made →
                    </Link>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        <p className="mt-6 text-xs text-gray-500 max-w-3xl">
          Branch profitability is the cost-centre report, not a second set of
          books: every bill raised at a branch posts under that branch&apos;s
          cost centre, so the two figures are the same query and can never
          disagree. Bills raised before a branch existed stay untagged, and the
          report says how many.
        </p>
      </div>
    </SidebarLayout>
  );
}

/* ─── The form ────────────────────────────────────────────────────────── */

function BranchForm({
  editing,
  warehouses,
  onCancel,
  onSaved,
  onError,
}: {
  editing: Branch | null;
  warehouses: Warehouse[];
  onCancel: () => void;
  onSaved: (message: string) => void;
  onError: (m: string | null) => void;
}) {
  const [code, setCode] = useState(editing?.code ?? '');
  const [name, setName] = useState(editing?.name ?? '');
  const [address, setAddress] = useState(editing?.address ?? '');
  const [phone, setPhone] = useState(editing?.phone ?? '');
  const [warehouseId, setWarehouseId] = useState(editing?.warehouseId ?? '');
  const [saving, setSaving] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    onError(null);
    if (!name.trim()) return onError('A branch needs a name.');
    if (!editing && !code.trim()) {
      return onError('A branch needs a short code — it goes on its bills.');
    }

    setSaving(true);
    try {
      const body = {
        name: name.trim(),
        address: address.trim(),
        phone: phone.trim(),
        warehouseId: warehouseId || '',
      };
      if (editing) {
        await api.patch(`/branches/${editing.id}`, body);
        onSaved(`${name.trim()} was updated.`);
      } else {
        const made: any = await api.post('/branches', {
          ...body,
          code: code.trim(),
        });
        onSaved(
          `${made?.name ?? name.trim()} added. Its bills number ` +
            `${made?.code ?? code.trim()}-… from 1.`,
        );
      }
    } catch (e: any) {
      onError(e?.message || 'Could not save that branch.');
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
        <Field label="Name">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Pune Shop"
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
          />
        </Field>
        <Field
          label="Code"
          hint={
            editing
              ? 'Fixed — every bill this branch has issued carries it.'
              : 'Up to 10 characters. Becomes the prefix: PUN-INV-00001.'
          }
        >
          <input
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
            disabled={Boolean(editing)}
            placeholder="PUN"
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm font-mono disabled:bg-gray-100 disabled:text-gray-500"
          />
        </Field>
        <Field label="Phone">
          <input
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            placeholder="Optional"
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
          />
        </Field>
        <Field
          label="Address on the bill"
          hint="Left blank, bills raised here print the business address."
        >
          <input
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="FC Road, Pune"
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
          />
        </Field>
        <Field
          label="Sells from"
          hint="The godown a line falls back to, so a sale here does not relieve another shop's stock."
        >
          <select
            value={warehouseId}
            onChange={(e) => setWarehouseId(e.target.value)}
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
          >
            <option value="">Whichever godown each line names</option>
            {warehouses.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        </Field>
      </div>

      {!editing && (
        <p className="mt-4 text-xs text-gray-500">
          The code cannot be changed afterwards, and it cannot be reused by
          another branch later — a customer holding{' '}
          <span className="font-mono">{(code || 'PUN').trim()}-INV-00042</span>{' '}
          has to still be able to be told which shop issued it. Adding the
          branch also creates its cost centre, which is how its profit is
          reported.
        </p>
      )}

      <div className="mt-4 flex justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="px-4 py-2 rounded-lg border border-gray-300 text-sm text-gray-700 hover:bg-gray-50"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={saving}
          className="px-4 py-2 rounded-lg bg-gray-900 text-white text-sm font-medium hover:bg-gray-800 disabled:opacity-50"
        >
          {saving ? 'Saving…' : editing ? 'Save' : 'Add branch'}
        </button>
      </div>
    </form>
  );
}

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
