'use client';

/**
 * Stock — valuation, lots, expiry, reorder, warehouses and stock documents
 * (roadmap Phase 3).
 *
 * THE DESIGN RULE ON THIS PAGE: a quantity and what it is worth are different
 * questions, and the page never lets one stand in for the other.
 *
 * Four places where that shows:
 *
 * 1. Valuation names its method on the page, beside the figure. A stock value
 *    without "FIFO" or "weighted average" next to it is not a valuation, and
 *    the two give different answers on the same data.
 *
 * 2. The cached counter is shown next to the derived quantity whenever they
 *    disagree. Not hidden and not silently corrected: a silent fix would
 *    conceal whatever wrote the counter behind the ledger's back.
 *
 * 3. Expired stock is its own row, above everything close to expiring,
 *    because it is not "nearly a problem" — it is already a loss, and in a
 *    regulated trade a liability.
 *
 * 4. Every stock document says on its face that it has not reached the
 *    accounts. A user who writes off 50,000 of damaged goods will reasonably
 *    assume the P&L knows, and it does not yet.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import SidebarLayout from '../components/SidebarLayout';
import { api } from '../lib/api';
import { formatAmount, formatDate } from '../lib/accounting';

const TABS = [
  { id: 'valuation', label: 'Valuation' },
  { id: 'lots', label: 'Batches' },
  { id: 'expiry', label: 'Expiry' },
  { id: 'reorder', label: 'Reorder' },
  { id: 'warehouses', label: 'Warehouses' },
  { id: 'documents', label: 'Transfers & adjustments' },
] as const;

type Tab = (typeof TABS)[number]['id'];

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export default function StockPage() {
  const [tab, setTab] = useState<Tab>('valuation');

  return (
    <SidebarLayout>
      <div className="p-6 max-w-7xl mx-auto">
        <div className="mb-6">
          <h1 className="text-2xl font-semibold text-gray-900">Stock</h1>
          <p className="text-sm text-gray-500 mt-1">
            What you hold, where it is, what it cost, and what is about to go
            out of date.
          </p>
        </div>

        <div className="flex gap-1 mb-6 border-b border-gray-200 overflow-x-auto">
          {TABS.map((t) => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px whitespace-nowrap ${
                tab === t.id
                  ? 'border-gray-900 text-gray-900'
                  : 'border-transparent text-gray-500 hover:text-gray-700'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {tab === 'valuation' && <ValuationTab />}
        {tab === 'lots' && <LotsTab />}
        {tab === 'expiry' && <ExpiryTab />}
        {tab === 'reorder' && <ReorderTab />}
        {tab === 'warehouses' && <WarehousesTab />}
        {tab === 'documents' && <DocumentsTab />}
      </div>
    </SidebarLayout>
  );
}

/* ---------------------------------------------------------------- */

function ValuationTab() {
  const [method, setMethod] = useState('FIFO');
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setData(null);
    api
      .get('/stock/valuation', { method })
      .then(setData)
      .catch((e: any) => setError(e?.message || 'Could not load the valuation.'));
  }, [method]);

  if (error) return <Err>{error}</Err>;
  if (!data) return <Loading />;

  return (
    <div>
      <div className="flex flex-wrap items-end gap-3 mb-4">
        <Field label="Method">
          <select
            value={method}
            onChange={(e) => setMethod(e.target.value)}
            className="border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white"
          >
            <option value="FIFO">FIFO</option>
            <option value="WEIGHTED_AVERAGE">Weighted average</option>
          </select>
        </Field>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-3 gap-3 mb-4">
        <Figure label="Products holding stock" value={String(data.rows.length)} />
        <Figure label="Units" value={String(data.totalQuantity)} />
        {/* The method sits on the figure, not in a footnote. */}
        <Figure
          label={`Value at cost (${method === 'FIFO' ? 'FIFO' : 'weighted avg'})`}
          value={formatAmount(data.totalValue)}
        />
      </div>

      {data.drifting?.length > 0 && (
        <Note tone="warn">
          <strong>
            {data.drifting.length} product
            {data.drifting.length === 1 ? '' : 's'} disagree with the stock
            ledger:
          </strong>{' '}
          {data.drifting.join(', ')}. The cached count was written by something
          that did not record a movement. The derived figure is the one to
          trust; the cache is shown beside it below.
        </Note>
      )}

      <div className="mt-4 overflow-x-auto rounded-lg border border-gray-200 bg-white">
        <table className="min-w-full text-sm">
          <thead className="bg-gray-50 text-gray-600">
            <tr>
              <Th>Product</Th>
              <Th>SKU</Th>
              <Th right>Quantity</Th>
              <Th right>Cost / unit</Th>
              <Th right>Value</Th>
              <Th>Cache</Th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {data.rows.map((r: any) => (
              <tr key={r.productId}>
                <Td>{r.name}</Td>
                <Td mono>{r.sku || '—'}</Td>
                <Td right mono>
                  {r.quantity} {r.unit}
                </Td>
                <Td right mono>{formatAmount(r.rate)}</Td>
                <Td right mono>{formatAmount(r.value)}</Td>
                <Td>
                  {r.agrees ? (
                    <span className="text-xs text-gray-400">agrees</span>
                  ) : (
                    <span className="text-xs text-amber-700">
                      counter says {r.cachedStock}
                    </span>
                  )}
                </Td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Note>{data.note}</Note>
    </div>
  );
}

function LotsTab() {
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .get('/stock/lots')
      .then(setData)
      .catch((e: any) => setError(e?.message || 'Could not load batches.'));
  }, []);

  if (error) return <Err>{error}</Err>;
  if (!data) return <Loading />;

  if (data.rows.length === 0) {
    return (
      <Empty>
        No batches yet. A batch appears once a product is set to track by batch
        and a purchase records one.
      </Empty>
    );
  }

  return (
    <div>
      {data.negativeLots > 0 && (
        <Note tone="warn">
          {data.negativeLots} batch
          {data.negativeLots === 1 ? ' has' : 'es have'} gone negative —
          something was issued that was never received. This is the only screen
          that shows it.
        </Note>
      )}

      <div className="mt-4 overflow-x-auto rounded-lg border border-gray-200 bg-white">
        <table className="min-w-full text-sm">
          <thead className="bg-gray-50 text-gray-600">
            <tr>
              <Th>Product</Th>
              <Th>Batch</Th>
              <Th>Expires</Th>
              <Th>Warehouse</Th>
              <Th right>Quantity</Th>
              <Th right>Cost</Th>
              <Th right>Value</Th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {data.rows.map((r: any, i: number) => (
              <tr key={i} className={r.negative ? 'bg-red-50/40' : ''}>
                <Td>{r.product}</Td>
                <Td mono>{r.batchNumber || '—'}</Td>
                <Td>{r.expiryDate ? formatDate(r.expiryDate) : '—'}</Td>
                <Td>{r.warehouse || 'Unlocated'}</Td>
                <Td right mono>
                  <span className={r.negative ? 'text-red-700 font-medium' : ''}>
                    {r.quantity}
                  </span>
                </Td>
                <Td right mono>{formatAmount(r.rate)}</Td>
                <Td right mono>{formatAmount(r.value)}</Td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Note>
        Listed soonest-expiry-first, which is the order stock should be issued
        in. A lot that expires next week goes before one received earlier that
        expires next year.
      </Note>
    </div>
  );
}

function ExpiryTab() {
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .get('/stock/expiry')
      .then(setData)
      .catch((e: any) => setError(e?.message || 'Could not load the expiry report.'));
  }, []);

  if (error) return <Err>{error}</Err>;
  if (!data) return <Loading />;

  if (data.products.length === 0) return <Empty>{data.note}</Empty>;

  return (
    <div>
      {data.expiredValue > 0 && (
        <Note tone="warn">
          <strong>{formatAmount(data.expiredValue)} of stock has already
          expired.</strong>{' '}
          That is a loss that has happened, not one that might. In a regulated
          trade it is also a liability while it remains sellable.
        </Note>
      )}

      {data.products.map((p: any) => (
        <div
          key={p.productId}
          className="mt-4 rounded-lg border border-gray-200 bg-white overflow-hidden"
        >
          <div className="px-4 py-2 bg-gray-50 border-b border-gray-200">
            <span className="font-medium text-gray-900 text-sm">{p.product}</span>
          </div>
          <table className="min-w-full text-sm">
            <tbody className="divide-y divide-gray-100">
              {p.buckets
                .filter((b: any) => b.quantity !== 0)
                .map((b: any) => (
                  <tr
                    key={b.label}
                    className={b.label === 'Expired' ? 'bg-red-50/50' : ''}
                  >
                    <Td>
                      <span
                        className={
                          b.label === 'Expired'
                            ? 'text-red-700 font-medium'
                            : ''
                        }
                      >
                        {b.label}
                      </span>
                    </Td>
                    <Td mono>
                      {b.lots
                        .map((l: any) => l.batchNumber || 'no batch')
                        .join(', ')}
                    </Td>
                    <Td right mono>
                      {b.quantity} {p.unit}
                    </Td>
                    <Td right mono>{formatAmount(b.value)}</Td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      ))}

      <Note>{data.note}</Note>
    </div>
  );
}

function ReorderTab() {
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .get('/stock/reorder')
      .then(setData)
      .catch((e: any) => setError(e?.message || 'Could not load reorder levels.'));
  }, []);

  if (error) return <Err>{error}</Err>;
  if (!data) return <Loading />;

  if (data.rows.length === 0) {
    return (
      <div>
        <Empty>
          Nothing needs reordering.
        </Empty>
        <Note>{data.note}</Note>
      </div>
    );
  }

  return (
    <div>
      <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
        <table className="min-w-full text-sm">
          <thead className="bg-gray-50 text-gray-600">
            <tr>
              <Th>Product</Th>
              <Th right>On hand</Th>
              <Th right>On order</Th>
              <Th right>Reorder at</Th>
              <Th right>Short by</Th>
              <Th right>Suggested order</Th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {data.rows.map((r: any) => (
              <tr key={r.productId}>
                <Td>{r.product}</Td>
                <Td right mono>{r.onHand}</Td>
                <Td right mono>{r.onOrder || '—'}</Td>
                <Td right mono>{r.reorderLevel}</Td>
                <Td right mono>
                  <span className="text-amber-700">{r.shortBy}</span>
                </Td>
                <Td right mono>
                  <span className="font-medium text-gray-900">
                    {r.suggestedOrder} {r.unit}
                  </span>
                </Td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Note>{data.note}</Note>
    </div>
  );
}

function WarehousesTab() {
  const [rows, setRows] = useState<any[] | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setRows(await api.get('/stock/warehouses'));
    } catch (e: any) {
      setError(e?.message || 'Could not load warehouses.');
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <div>
      <div className="flex items-center justify-between mb-4">
        <p className="text-sm text-gray-500">
          Where stock sits. A movement with no warehouse is &ldquo;unlocated&rdquo;,
          which is every movement a single-location business will ever record.
        </p>
        <button
          onClick={() => setShowForm((s) => !s)}
          className="px-4 py-2 rounded-lg bg-gray-900 text-white text-sm font-medium hover:bg-gray-800 shrink-0 ml-4"
        >
          {showForm ? 'Close' : 'Add a warehouse'}
        </button>
      </div>

      {error && <Err>{error}</Err>}

      {showForm && (
        <WarehouseForm
          onSaved={() => {
            setShowForm(false);
            load();
          }}
        />
      )}

      {!rows && <Loading />}

      {rows && rows.length === 0 && (
        <Empty>
          No warehouses yet. Everything is recorded as unlocated, which is
          correct until you have more than one place to keep stock.
        </Empty>
      )}

      {rows && rows.length > 0 && (
        <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
          <table className="min-w-full text-sm">
            <thead className="bg-gray-50 text-gray-600">
              <tr>
                <Th>Name</Th>
                <Th>Code</Th>
                <Th>Address</Th>
                <Th right>Units held</Th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {rows.map((w) => (
                <tr key={w.id} className={w.isActive ? '' : 'opacity-50'}>
                  <Td>
                    <span className="font-medium text-gray-900">{w.name}</span>
                    {w.isDefault && (
                      <span className="ml-2 text-[11px] px-1.5 py-0.5 rounded bg-gray-100 text-gray-600">
                        default
                      </span>
                    )}
                  </Td>
                  <Td mono>{w.code || '—'}</Td>
                  <Td>{w.address || '—'}</Td>
                  <Td right mono>{w.quantityOnHand}</Td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Note>
        A warehouse has no ledger of its own, unlike a bank account. Stock in
        two godowns is one Stock-in-Hand figure on the Balance Sheet; splitting
        it into two accounts would invite reconciling the halves against a
        single physical total.
      </Note>
    </div>
  );
}

function WarehouseForm({ onSaved }: { onSaved: () => void }) {
  const [form, setForm] = useState({ name: '', code: '', address: '' });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setSaving(true);
    setError(null);
    try {
      await api.post('/stock/warehouses', form);
      onSaved();
    } catch (e: any) {
      setError(e?.message || 'Could not save the warehouse.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mb-6 rounded-lg border border-gray-200 bg-white p-4">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <Field label="Name">
          <Input
            value={form.name}
            onChange={(v) => setForm((f) => ({ ...f, name: v }))}
            placeholder="Main Godown"
          />
        </Field>
        <Field label="Code">
          <Input
            value={form.code}
            onChange={(v) => setForm((f) => ({ ...f, code: v }))}
          />
        </Field>
        <Field label="Address">
          <Input
            value={form.address}
            onChange={(v) => setForm((f) => ({ ...f, address: v }))}
          />
        </Field>
      </div>
      {error && <p className="text-sm text-red-700 mt-3">{error}</p>}
      <button
        onClick={submit}
        disabled={saving || !form.name.trim()}
        className="mt-4 px-4 py-2 rounded-lg bg-gray-900 text-white text-sm font-medium disabled:opacity-40"
      >
        {saving ? 'Saving…' : 'Add warehouse'}
      </button>
    </div>
  );
}

function DocumentsTab() {
  const [rows, setRows] = useState<any[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setRows(await api.get('/stock/documents'));
    } catch (e: any) {
      setError(e?.message || 'Could not load stock documents.');
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const label = (t: string) =>
    t === 'TRANSFER' ? 'Transfer' : t === 'ADJUSTMENT' ? 'Adjustment' : 'Stock journal';

  return (
    <div>
      {error && <Err>{error}</Err>}

      <Note>
        <strong>None of these reaches your accounts yet.</strong> Stock moves
        correctly, but tying inventory to the Balance Sheet is still
        outstanding, so a write-off here does not yet appear in the P&amp;L. A
        transfer never should: it moves stock between your own locations, so
        what you hold and what it is worth are unchanged.
      </Note>

      {!rows && <Loading />}

      {rows && rows.length === 0 && (
        <Empty>
          No transfers, adjustments or stock journals yet.
        </Empty>
      )}

      {rows && rows.length > 0 && (
        <div className="mt-4 overflow-x-auto rounded-lg border border-gray-200 bg-white">
          <table className="min-w-full text-sm">
            <thead className="bg-gray-50 text-gray-600">
              <tr>
                <Th>Number</Th>
                <Th>Date</Th>
                <Th>Kind</Th>
                <Th>From → to</Th>
                <Th>Reason</Th>
                <Th right>Lines</Th>
                <Th />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {rows.map((d) => (
                <DocRow key={d.id} doc={d} label={label(d.type)} onChanged={load} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function DocRow({
  doc,
  label,
  onChanged,
}: {
  doc: any;
  label: string;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reverse = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.post(`/stock/documents/${doc.id}/reverse`, {});
      onChanged();
    } catch (e: any) {
      setError(e?.message || 'Could not reverse it.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <tr>
      <Td mono>{doc.number}</Td>
      <Td>{formatDate(doc.date)}</Td>
      <Td>{label}</Td>
      <Td>
        {doc.fromWarehouse?.name || '—'}
        {doc.type === 'TRANSFER' ? ` → ${doc.toWarehouse?.name || '—'}` : ''}
      </Td>
      <Td>
        {doc.reason || '—'}
        {error && (
          <span className="block text-[11px] text-red-600 mt-0.5">{error}</span>
        )}
      </Td>
      <Td right mono>{doc.items?.length ?? 0}</Td>
      <Td right>
        <button
          onClick={reverse}
          disabled={busy}
          className="px-2.5 py-1 rounded border border-gray-300 text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-40"
        >
          Reverse
        </button>
      </Td>
    </tr>
  );
}

/* ---------------------------------------------------------------- */

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="block text-xs font-medium text-gray-600 mb-1">{label}</span>
      {children}
    </label>
  );
}

function Input({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  return (
    <input
      value={value}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
      className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
    />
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

function Note({ children, tone }: { children: React.ReactNode; tone?: 'good' | 'warn' }) {
  const cls =
    tone === 'good'
      ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
      : tone === 'warn'
        ? 'border-amber-200 bg-amber-50 text-amber-900'
        : 'border-gray-200 bg-gray-50 text-gray-600';
  return (
    <div className={`mt-4 rounded-lg border px-4 py-3 text-sm ${cls}`}>{children}</div>
  );
}

function Err({ children }: { children: React.ReactNode }) {
  return (
    <div className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
      {children}
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-gray-200 bg-white px-4 py-10 text-center">
      <p className="text-sm text-gray-600 max-w-md mx-auto">{children}</p>
    </div>
  );
}

function Loading() {
  return <p className="text-sm text-gray-500">Loading…</p>;
}

function Th({ children, right }: { children?: React.ReactNode; right?: boolean }) {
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
      className={`px-3 py-2 text-gray-700 ${right ? 'text-right' : ''} ${
        mono ? 'font-mono text-xs' : ''
      }`}
    >
      {children}
    </td>
  );
}
