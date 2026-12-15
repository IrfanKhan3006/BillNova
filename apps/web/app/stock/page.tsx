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
 *
 * 5. Ageing leads with the value stuck, not with the oldest item. "Your
 *    oldest stock is 400 days old" is a fact about one forgotten unit;
 *    "2.4 lakh has sat for over 90 days" is working capital, and it is the
 *    one of the two a buyer can act on.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import SidebarLayout from '../components/SidebarLayout';
import { api } from '../lib/api';
import { formatAmount, formatDate } from '../lib/accounting';

const TABS = [
  { id: 'valuation', label: 'Valuation' },
  { id: 'lots', label: 'Batches' },
  { id: 'expiry', label: 'Expiry' },
  { id: 'ageing', label: 'Ageing' },
  { id: 'reorder', label: 'Reorder' },
  { id: 'closing', label: 'Closing stock' },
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
        {tab === 'ageing' && <AgeingTab />}
        {tab === 'reorder' && <ReorderTab />}
        {tab === 'closing' && <ClosingStockTab />}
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

/* ─── Ageing ──────────────────────────────────────────────────────────── */

function AgeingTab() {
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [beyondDays, setBeyondDays] = useState(90);
  const [asOn, setAsOn] = useState('');
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setData(null);
    try {
      setData(
        await api.get('/stock/ageing', {
          beyondDays: String(beyondDays),
          ...(asOn ? { asOn } : {}),
        }),
      );
    } catch (e: any) {
      setError(e?.message || 'Could not load the ageing report.');
    } finally {
      setLoading(false);
    }
  }, [beyondDays, asOn]);

  useEffect(() => {
    load();
  }, [load]);

  if (error) return <Err>{error}</Err>;

  return (
    <div>
      <div className="flex flex-wrap items-end gap-3 mb-4">
        <Field label="Count as stuck beyond">
          <select
            value={beyondDays}
            onChange={(e) => setBeyondDays(Number(e.target.value))}
            className="border border-gray-300 rounded-lg px-3 py-2 text-sm"
          >
            {[31, 61, 91, 181].map((d) => (
              <option key={d} value={d}>
                {d - 1} days
              </option>
            ))}
          </select>
        </Field>
        <Field label="As on">
          <input
            type="date"
            value={asOn}
            onChange={(e) => setAsOn(e.target.value)}
            className="border border-gray-300 rounded-lg px-3 py-2 text-sm"
          />
        </Field>
      </div>

      {loading && <Loading />}

      {data && data.rows.length === 0 && (
        <Empty>
          Nothing is on hand, so there is nothing to age. Stock appears here
          once a purchase or an opening balance has been recorded.
        </Empty>
      )}

      {data && data.rows.length > 0 && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
            <Figure label="Stock value" value={formatAmount(data.totalValue)} />
            <Figure
              label={`Sitting beyond ${data.beyondDays - 1} days`}
              value={formatAmount(data.stuckValue)}
              tone={data.stuckValue > 0 ? 'warn' : 'good'}
              hint={
                data.stuckPct === null
                  ? undefined
                  : `${data.stuckPct}% of what you hold`
              }
            />
            <Figure
              label="Products with stock stuck"
              value={String(data.slowMoving.length)}
            />
            {data.openingValue > 0 ? (
              <Figure
                label="Of that, age unknown"
                value={formatAmount(data.openingValue)}
                hint="Carried over from before the stock ledger — no arrival date exists"
              />
            ) : (
              <Figure
                label="Products on hand"
                value={String(data.rows.length)}
              />
            )}
          </div>

          <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white mb-6">
            <table className="min-w-full text-sm">
              <thead className="bg-gray-50 text-gray-600">
                <tr>
                  <Th>Age of stock on hand</Th>
                  <Th right>Quantity</Th>
                  <Th right>Value</Th>
                  <Th right>Share of value</Th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {data.totals.map((b: any) => {
                  const share =
                    data.totalValue > 0
                      ? (num(b.value) / num(data.totalValue)) * 100
                      : 0;
                  return (
                    <tr key={b.label}>
                      <Td>
                        <span
                          className={
                            b.fromDays >= data.beyondDays
                              ? 'text-amber-800 font-medium'
                              : ''
                          }
                        >
                          {b.label}
                        </span>
                      </Td>
                      <Td right mono>{b.quantity}</Td>
                      <Td right mono>{formatAmount(b.value)}</Td>
                      <Td right mono>{share.toFixed(1)}%</Td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {data.slowMoving.length > 0 && (
            <>
              <h2 className="text-sm font-semibold text-gray-900 mb-2">
                Slowest moving first
              </h2>
              <p className="text-xs text-gray-500 mb-3">
                Ranked by the value stuck beyond {data.beyondDays - 1} days, not
                by age. Four hundred two-rupee screws that have sat for a year
                are a tidy shelf; one machine at four lakh is working capital.
              </p>
              <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
                <table className="min-w-full text-sm">
                  <thead className="bg-gray-50 text-gray-600">
                    <tr>
                      <Th>Product</Th>
                      <Th right>Quantity stuck</Th>
                      <Th right>Value stuck</Th>
                      <Th right>Oldest</Th>
                      <Th right>Average age</Th>
                      <Th />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {data.slowMoving.map((r: any) => {
                      const detail = data.rows.find(
                        (x: any) => x.productId === r.productId,
                      );
                      return (
                        <React.Fragment key={r.productId}>
                          <tr className="hover:bg-gray-50">
                            <Td>{r.product}</Td>
                            <Td right mono>
                              {r.quantity} {r.unit}
                            </Td>
                            <Td right mono>{formatAmount(r.value)}</Td>
                            <Td right mono>
                              {r.oldestDays === null ? (
                                <span
                                  className="text-gray-400"
                                  title="All of this product's stock predates the stock ledger, so no arrival date exists to age it from."
                                >
                                  not known
                                </span>
                              ) : (
                                `${r.oldestDays}d`
                              )}
                            </Td>
                            <Td right mono>
                              {r.averageDays === null ? (
                                <span className="text-gray-400">—</span>
                              ) : (
                                `${r.averageDays}d`
                              )}
                            </Td>
                            <Td>
                              {detail && (
                                <button
                                  onClick={() =>
                                    setOpen((o) =>
                                      o === r.productId ? null : r.productId,
                                    )
                                  }
                                  className="text-xs text-gray-700 hover:underline"
                                >
                                  {open === r.productId ? 'Hide bands' : 'Bands'}
                                </button>
                              )}
                            </Td>
                          </tr>
                          {open === r.productId &&
                            detail?.buckets
                              .filter((b: any) => b.quantity !== 0)
                              .map((b: any) => (
                                <tr key={b.label} className="bg-gray-50">
                                  <Td>
                                    <span className="pl-6 text-gray-600">
                                      {b.label}
                                    </span>
                                  </Td>
                                  <Td right mono>{b.quantity}</Td>
                                  <Td right mono>{formatAmount(b.value)}</Td>
                                  <Td />
                                  <Td />
                                  <Td />
                                </tr>
                              ))}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {data.openingValue > 0 && (
            <Note>
              <strong>
                {formatAmount(data.openingValue)} of this stock has no knowable
                age.
              </strong>{' '}
              It came across as an opening balance when the stock ledger was
              introduced, and an opening balance stands in for a whole
              pre-ledger history — the date on it is a placeholder, not the day
              the goods arrived. It is banded on its own and left out of the
              oldest and average figures rather than being given an age it
              cannot have. It is counted as stuck, because stock that predates
              the ledger and is still on the shelf is at least that old.
            </Note>
          )}

          {data.rows.some((r: any) => r.quantity < 0) && (
            <Note tone="warn">
              Some products show a negative quantity: more was issued than was
              ever received. They are left on this report rather than dropped,
              so its totals still agree with the valuation — but the cause is
              usually a purchase that was never entered.
            </Note>
          )}

          <Note>{data.note}</Note>
        </>
      )}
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

/* ─── Closing stock (roadmap R9) ──────────────────────────────────────── */

/**
 * THE DESIGN RULE HERE: nothing posts without someone choosing to.
 *
 * Closing stock is the one figure in a small trader's accounts that moves
 * profit by lakhs and has no document behind it, which makes it the first
 * thing an auditor questions. "The software worked it out" is a poor answer
 * and "a cron job posted it" is a worse one, so the valuation is shown, the
 * entry is shown line by line, and a person presses the button.
 */
function ClosingStockTab() {
  const [preview, setPreview] = useState<any>(null);
  const [rows, setRows] = useState<any[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [asOn, setAsOn] = useState('');
  const [method, setMethod] = useState('FIFO');
  const [counted, setCounted] = useState('');
  const [countedReason, setCountedReason] = useState('');
  const [narration, setNarration] = useState('');

  const load = useCallback(async () => {
    setError(null);
    try {
      const [p, list] = await Promise.all([
        api.get('/stock/closing/preview', {
          ...(asOn ? { asOn } : {}),
          method,
        }),
        api.get('/stock/closing'),
      ]);
      setPreview(p);
      setRows(list);
    } catch (e: any) {
      setError(e?.message || 'Could not load closing stock.');
    }
  }, [asOn, method]);

  useEffect(() => {
    load();
  }, [load]);

  const post = async () => {
    setError(null);
    setNotice(null);
    setSaving(true);
    try {
      const amount = counted.trim() === '' ? undefined : Number(counted);
      const res: any = await api.post('/stock/closing', {
        ...(asOn ? { asOn } : {}),
        method,
        ...(amount !== undefined ? { amount } : {}),
        ...(countedReason.trim() ? { countedReason: countedReason.trim() } : {}),
        ...(narration.trim() ? { narration: narration.trim() } : {}),
      });
      setNotice(res?.effect ?? 'Posted.');
      setCounted('');
      setCountedReason('');
      setNarration('');
      load();
    } catch (e: any) {
      setError(e?.message || 'Could not post closing stock.');
    } finally {
      setSaving(false);
    }
  };

  const withdraw = async (row: any) => {
    if (
      !window.confirm(
        `Withdraw the closing stock of ${formatAmount(row.amount)} as at ` +
          `${formatDate(row.asOn)}?\n\nBoth entries are reversed, not ` +
          `deleted — so a statement printed before today still reproduces.`,
      )
    ) {
      return;
    }
    try {
      const res: any = await api.delete(`/stock/closing/${row.id}`);
      setNotice(res?.effect ?? 'Withdrawn.');
      load();
    } catch (e: any) {
      setError(e?.message || 'Could not withdraw that entry.');
    }
  };

  if (!preview && !error) return <Loading />;

  const override =
    counted.trim() !== '' &&
    Math.abs(Number(counted) - num(preview?.valuation)) >= 0.01;

  return (
    <div>
      {error && <Err>{error}</Err>}
      {notice && <Note tone="good">{notice}</Note>}

      <div className="flex flex-wrap items-end gap-3 mb-4">
        <Field label="Period ends">
          <input
            type="date"
            value={asOn}
            onChange={(e) => setAsOn(e.target.value)}
            className="border border-gray-300 rounded-lg px-3 py-2 text-sm"
          />
        </Field>
        <Field label="Valued at">
          <select
            value={method}
            onChange={(e) => setMethod(e.target.value)}
            className="border border-gray-300 rounded-lg px-3 py-2 text-sm"
          >
            <option value="FIFO">FIFO</option>
            <option value="WEIGHTED_AVERAGE">Weighted average</option>
          </select>
        </Field>
      </div>

      {preview && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
            <Figure
              label={`Stock at cost on ${formatDate(preview.asOn)}`}
              value={formatAmount(preview.valuation)}
            />
            <Figure
              label="Purchases charged this period"
              value={formatAmount(preview.purchasesInPeriod)}
              hint="What the P&L currently carries in full"
            />
            <Figure label="Financial year" value={preview.fiscalYear} />
            <Figure
              label="Already closed on this date"
              value={preview.alreadyPosted ? 'Yes' : 'No'}
              tone={preview.alreadyPosted ? 'good' : undefined}
            />
          </div>

          <div className="rounded-lg border border-gray-200 bg-white overflow-hidden mb-4">
            <div className="px-4 py-2 bg-gray-50 border-b border-gray-200 text-sm font-medium text-gray-900">
              The entry this will post
            </div>
            <table className="min-w-full text-sm">
              <tbody className="divide-y divide-gray-100">
                {preview.entry.map((l: any) => (
                  <tr key={l.ledger}>
                    <Td mono>{l.ledger}</Td>
                    <Td>{l.side === 'DEBIT' ? 'Debit' : 'Credit'}</Td>
                    <Td right mono>
                      {formatAmount(
                        counted.trim() === '' ? l.amount : Number(counted),
                      )}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {!preview.alreadyPosted && (
            <div className="rounded-lg border border-gray-200 bg-white p-4 sm:p-6 mb-4">
              <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
                <Field label="Physical count, if it differs">
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    value={counted}
                    onChange={(e) => setCounted(e.target.value)}
                    placeholder={String(num(preview.valuation))}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                  />
                </Field>
                {override && (
                  <Field label="Why it differs — required">
                    <input
                      value={countedReason}
                      onChange={(e) => setCountedReason(e.target.value)}
                      placeholder="Counted on 31 March; 14 units damaged in transit"
                      className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                    />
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

              {override && (
                <Note tone="warn">
                  You are posting a figure the stock ledger does not agree with.
                  That is allowed, and often right — a physical count is better
                  evidence than a ledger — but the reason is recorded against
                  the entry, because this is the easiest line in a set of
                  accounts to dress up a year with.
                </Note>
              )}

              <div className="mt-4 flex items-center justify-between gap-3">
                <p className="text-xs text-gray-500 max-w-xl">{preview.note}</p>
                <button
                  onClick={post}
                  disabled={saving || num(preview.valuation) === 0}
                  className="shrink-0 px-4 py-2 rounded-lg bg-gray-900 text-white text-sm font-medium hover:bg-gray-800 disabled:opacity-50"
                >
                  {saving ? 'Posting…' : 'Post closing stock'}
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {rows && rows.length > 0 && (
        <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
          <table className="min-w-full text-sm">
            <thead className="bg-gray-50 text-gray-600">
              <tr>
                <Th>Period end</Th>
                <Th>Method</Th>
                <Th right>Ledger said</Th>
                <Th right>Posted</Th>
                <Th>Why it differed</Th>
                <Th />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {rows.map((r) => (
                <tr key={r.id} className="hover:bg-gray-50">
                  <Td>{formatDate(r.asOn)}</Td>
                  <Td>{r.method === 'WEIGHTED_AVERAGE' ? 'Wtd avg' : 'FIFO'}</Td>
                  <Td right mono>{formatAmount(r.valuation)}</Td>
                  <Td right mono>{formatAmount(r.amount)}</Td>
                  <Td>
                    {r.difference === 0 ? (
                      <span className="text-gray-400">—</span>
                    ) : (
                      <span className="text-amber-800">
                        {r.countedReason}
                      </span>
                    )}
                  </Td>
                  <Td>
                    <button
                      onClick={() => withdraw(r)}
                      className="text-xs text-red-600 hover:underline"
                    >
                      Withdraw
                    </button>
                  </Td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Note>
        A closing entry is dated the period end and carried back out on the
        following day, because goods unsold on the last day are a cost of the
        period that finally sells them. A Profit &amp; Loss that spans both the
        closing and its reversal therefore shows neither — read the statement
        up to the date you closed.
      </Note>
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
