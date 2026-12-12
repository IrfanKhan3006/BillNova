'use client';

/**
 * GST — the registers and the returns (roadmap Phase 2).
 *
 * Deliberately a separate page from Accounting rather than another tab on it.
 * The two read different things and are gated differently: Accounting reads
 * `journal_lines` and is hidden until a tenant's chart of accounts has been
 * reviewed, while this reads the tenant's own documents grouped by a tax rate
 * they entered themselves. There is no accounting judgement here, so there is
 * nothing to review before showing it.
 *
 * THE DESIGN RULE ON THIS PAGE: what a return REFUSES is as prominent as what
 * it files. A GSTR-1 that quietly dropped four invoices and showed a confident
 * total would be worse than useless -- the tenant files it, the figures are
 * short, and nobody finds out until the department asks. So every exclusion is
 * shown, with its reason, above the tables.
 */

import React, { useCallback, useEffect, useState } from 'react';
import SidebarLayout from '../components/SidebarLayout';
import { api } from '../lib/api';
import { downloadCsv } from '../lib/exportCsv';
import { formatAmount, formatDate } from '../lib/accounting';

type Tab = 'outward' | 'inward' | 'gstr1' | 'gstr3b';

const TABS: { id: Tab; label: string }[] = [
  { id: 'outward', label: 'Sales register' },
  { id: 'inward', label: 'Purchase register' },
  { id: 'gstr1', label: 'GSTR-1' },
  { id: 'gstr3b', label: 'GSTR-3B' },
];

const EXCLUSION_LABEL: Record<string, string> = {
  PLACE_OF_SUPPLY_UNKNOWN:
    'No place of supply — add the customer’s state, then this can be filed',
  NO_PLACE_OF_SUPPLY: 'No place of supply recorded',
  NON_STATUTORY_RATE: 'Carries a tax rate that GST does not allow',
  ZERO_VALUE: 'Zero value',
};

function monthBounds(month: string) {
  const [y, m] = month.split('-').map(Number);
  const from = new Date(y, m - 1, 1);
  const to = new Date(y, m, 0);
  return {
    from: `${y}-${String(m).padStart(2, '0')}-01`,
    to: `${y}-${String(m).padStart(2, '0')}-${String(to.getDate()).padStart(2, '0')}`,
    label: from.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' }),
  };
}

export default function GstPage() {
  const now = new Date();
  const [month, setMonth] = useState(
    `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`,
  );
  const [tab, setTab] = useState<Tab>('outward');
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const period = monthBounds(month);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    // Cleared before the request, not after: a stale register under a new
    // month's heading is the bug a tab switch caused on the accounting page.
    setData(null);
    try {
      const path =
        tab === 'outward'
          ? '/gst/registers/outward'
          : tab === 'inward'
            ? '/gst/registers/inward'
            : tab === 'gstr1'
              ? '/gst/gstr1'
              : '/gst/gstr3b';
      const result = await api.get(`${path}?from=${period.from}&to=${period.to}`);
      setData(result);
    } catch (err: any) {
      setError(err?.message || 'Could not load this period.');
    } finally {
      setLoading(false);
    }
  }, [tab, period.from, period.to]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <SidebarLayout>
      <div className="p-4 sm:p-6 max-w-7xl mx-auto">
        <div className="flex flex-wrap items-end justify-between gap-4 mb-6">
          <div>
            <h1 className="text-2xl font-bold text-white">GST</h1>
            <p className="text-sm text-zinc-400 mt-1">
              Registers and returns for {period.label}
            </p>
          </div>
          <div>
            <label className="block text-xs font-semibold text-zinc-300 mb-1">
              Period
            </label>
            <input
              type="month"
              value={month}
              onChange={(e) => setMonth(e.target.value)}
              className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-white focus:outline-none focus:border-emerald-500"
            />
          </div>
        </div>

        <div className="flex flex-wrap gap-2 mb-6 border-b border-zinc-800">
          {TABS.map((t) => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className={`px-4 py-2 text-sm font-semibold border-b-2 -mb-px transition ${
                tab === t.id
                  ? 'border-emerald-500 text-emerald-400'
                  : 'border-transparent text-zinc-400 hover:text-zinc-200'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {loading && <p className="text-sm text-zinc-400">Loading…</p>}

        {error && (
          <div className="rounded-lg border border-amber-900/60 bg-amber-950/30 p-4">
            <p className="text-sm text-amber-200">{error}</p>
          </div>
        )}

        {!loading && !error && data && (
          <>
            {(tab === 'outward' || tab === 'inward') && (
              <RegisterView data={data} label={period.label} />
            )}
            {tab === 'gstr1' && <Gstr1View data={data} label={period.label} />}
            {tab === 'gstr3b' && <Gstr3bView data={data} />}
          </>
        )}
      </div>
    </SidebarLayout>
  );
}

function Warning({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-amber-900/60 bg-amber-950/30 p-4 mb-4">
      <p className="text-sm text-amber-200">{children}</p>
    </div>
  );
}

function RegisterView({ data, label }: { data: any; label: string }) {
  const slabs = data.slabs;
  const hsn = data.hsnSummary;

  return (
    <div className="space-y-6">
      {!data.tenant?.canFile && (
        <Warning>
          This business has no GSTIN or state code on record, so nothing here
          can be filed yet. Add them in Business settings.
        </Warning>
      )}

      {slabs.nonStatutoryRates?.length > 0 && (
        <Warning>
          <strong>
            {slabs.nonStatutoryRates.join('%, ')}% is not a GST rate.
          </strong>{' '}
          Documents at that rate are shown here because the money was really
          collected, but a return cannot carry them. Correct the rate on those
          documents.
        </Warning>
      )}

      {Number(slabs.undeterminedTaxableValue) > 0 && (
        <Warning>
          {slabs.undeterminedLineCount} line(s) worth{' '}
          {formatAmount(slabs.undeterminedTaxableValue)} have no determinable
          place of supply. A return must refuse them. Adding the customer’s
          state code fixes it for future documents.
        </Warning>
      )}

      <Section
        title="By tax rate"
        onExport={() =>
          downloadCsv(
            `gst-register-${label}.csv`,
            ['Rate %', 'Taxable', 'CGST', 'SGST', 'IGST', 'Cess', 'Tax', 'Documents'],
            slabs.rows.map((r: any) => [
              r.taxRate,
              r.taxableValue,
              r.cgstAmount,
              r.sgstAmount,
              r.igstAmount,
              r.cessAmount,
              r.totalTax,
              r.documentCount,
            ]),
          )
        }
      >
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-zinc-400 border-b border-zinc-800">
              <th className="py-2">Rate</th>
              <th className="py-2 text-right">Taxable value</th>
              <th className="py-2 text-right">CGST</th>
              <th className="py-2 text-right">SGST</th>
              <th className="py-2 text-right">IGST</th>
              <th className="py-2 text-right">Total tax</th>
              <th className="py-2 text-right">Docs</th>
            </tr>
          </thead>
          <tbody>
            {slabs.rows.map((r: any) => (
              <tr
                key={r.taxRate}
                className="border-b border-zinc-900 text-zinc-200"
              >
                <td className="py-2">
                  {r.taxRate}%
                  {r.isNonStatutory && (
                    <span className="ml-2 text-[11px] text-amber-400">
                      not a GST rate
                    </span>
                  )}
                </td>
                <td className="py-2 text-right">{formatAmount(r.taxableValue)}</td>
                <td className="py-2 text-right">{formatAmount(r.cgstAmount)}</td>
                <td className="py-2 text-right">{formatAmount(r.sgstAmount)}</td>
                <td className="py-2 text-right">{formatAmount(r.igstAmount)}</td>
                <td className="py-2 text-right">{formatAmount(r.totalTax)}</td>
                <td className="py-2 text-right">{r.documentCount}</td>
              </tr>
            ))}
            <tr className="font-semibold text-white">
              <td className="py-2">Total</td>
              <td className="py-2 text-right">{formatAmount(slabs.taxableValue)}</td>
              <td colSpan={3} />
              <td className="py-2 text-right">{formatAmount(slabs.totalTax)}</td>
              <td className="py-2 text-right">{slabs.documentCount}</td>
            </tr>
          </tbody>
        </table>
      </Section>

      <Section title="HSN summary">
        {hsn.unfilableRows > 0 && (
          <Warning>
            {hsn.unfilableRows} row(s) worth{' '}
            {formatAmount(hsn.unfilableTaxableValue)} cannot be filed: they are
            missing an HSN code or a unit. Set the HSN code on those products.
          </Warning>
        )}
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-zinc-400 border-b border-zinc-800">
              <th className="py-2">HSN / SAC</th>
              <th className="py-2">Unit</th>
              <th className="py-2 text-right">Quantity</th>
              <th className="py-2 text-right">Taxable value</th>
              <th className="py-2 text-right">Tax</th>
            </tr>
          </thead>
          <tbody>
            {hsn.rows.map((r: any, i: number) => (
              <tr
                key={`${r.hsnCode}-${r.uqc}-${i}`}
                className="border-b border-zinc-900 text-zinc-200"
              >
                <td className="py-2">
                  {r.hsnCode ?? (
                    <span className="text-amber-400">not set</span>
                  )}
                </td>
                <td className="py-2">
                  {r.uqc ?? <span className="text-amber-400">not set</span>}
                </td>
                <td className="py-2 text-right">{formatAmount(r.quantity)}</td>
                <td className="py-2 text-right">{formatAmount(r.taxableValue)}</td>
                <td className="py-2 text-right">{formatAmount(r.totalTax)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>

      {data.reconciles === false && (
        <Warning>
          The rate register and the HSN summary disagree on taxable value. They
          read the same lines, so this is a bug — please report it.
        </Warning>
      )}
    </div>
  );
}

function Gstr1View({ data, label }: { data: any; label: string }) {
  return (
    <div className="space-y-6">
      {!data.complete && (
        <Warning>
          <strong>
            {data.excluded.length} document(s) are not in this return.
          </strong>{' '}
          They are listed below with the reason. The totals cover only what can
          be filed — file this and those supplies are not declared.
        </Warning>
      )}

      <Section title={`Totals filed — ${label}`}>
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-4 text-sm">
          <Figure label="Taxable value" value={data.totals.taxableValue} />
          <Figure label="CGST" value={data.totals.cgstAmount} />
          <Figure label="SGST" value={data.totals.sgstAmount} />
          <Figure label="IGST" value={data.totals.igstAmount} />
          <Figure label="Documents" value={data.totals.documentCount} plain />
        </div>
      </Section>

      {data.excluded.length > 0 && (
        <Section
          title="Not filed"
          onExport={() =>
            downloadCsv(
              `gstr1-excluded-${label}.csv`,
              ['Document', 'Reason', 'Detail'],
              data.excluded.map((x: any) => [
                x.number,
                EXCLUSION_LABEL[x.reason] ?? x.reason,
                x.detail ?? '',
              ]),
            )
          }
        >
          <ul className="text-sm space-y-2">
            {data.excluded.map((x: any) => (
              <li
                key={x.documentId}
                className="flex flex-wrap gap-2 border-b border-zinc-900 pb-2"
              >
                <span className="font-mono text-zinc-200">{x.number}</span>
                <span className="text-amber-300">
                  {EXCLUSION_LABEL[x.reason] ?? x.reason}
                </span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      <Section title={`B2B — ${data.b2b.length} invoice(s)`}>
        <InvoiceTable rows={data.b2b} />
      </Section>

      {data.b2cl.length > 0 && (
        <Section title={`B2C large — ${data.b2cl.length}`}>
          <InvoiceTable rows={data.b2cl} />
        </Section>
      )}

      <Section title={`B2C small — ${data.b2cs.length} consolidated row(s)`}>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-zinc-400 border-b border-zinc-800">
              <th className="py-2">Place of supply</th>
              <th className="py-2">Type</th>
              <th className="py-2 text-right">Rate</th>
              <th className="py-2 text-right">Taxable value</th>
              <th className="py-2 text-right">Tax</th>
            </tr>
          </thead>
          <tbody>
            {data.b2cs.map((r: any, i: number) => (
              <tr key={i} className="border-b border-zinc-900 text-zinc-200">
                <td className="py-2">{r.placeOfSupply}</td>
                <td className="py-2">{r.supplyType}</td>
                <td className="py-2 text-right">{r.rate}%</td>
                <td className="py-2 text-right">{formatAmount(r.taxableValue)}</td>
                <td className="py-2 text-right">
                  {formatAmount(
                    Number(r.cgstAmount) +
                      Number(r.sgstAmount) +
                      Number(r.igstAmount),
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>

      {data.cdnr.length + data.cdnur.length > 0 && (
        <Section title={`Credit and debit notes — ${data.cdnr.length + data.cdnur.length}`}>
          <InvoiceTable rows={[...data.cdnr, ...data.cdnur]} />
        </Section>
      )}

      <p className="text-xs text-zinc-500">
        The portal JSON for this period is at{' '}
        <code className="text-zinc-400">/gst/gstr1/json</code>. Validate it with
        the GST offline utility before filing — this page matches the published
        schema, which is not the same as the portal accepting it.
      </p>
    </div>
  );
}

function Gstr3bView({ data }: { data: any }) {
  return (
    <div className="space-y-6">
      {!data.basedOnCompleteGstr1 && (
        <Warning>
          This is built on a GSTR-1 that excluded {data.excludedFromGstr1}{' '}
          document(s), so the liability below is understated by whatever those
          supplies carry.
        </Warning>
      )}

      <Section title="3.1(a) — Outward taxable supplies">
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-sm">
          <Figure label="Taxable value" value={data.outward.taxableValue} />
          <Figure label="IGST" value={data.outward.igstAmount} />
          <Figure label="CGST" value={data.outward.cgstAmount} />
          <Figure label="SGST" value={data.outward.sgstAmount} />
        </div>
      </Section>

      <Section title="4 — Input tax credit">
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-sm">
          <Figure label="Available IGST" value={data.itcAvailable.igstAmount} />
          <Figure label="Available CGST" value={data.itcAvailable.cgstAmount} />
          <Figure label="Available SGST" value={data.itcAvailable.sgstAmount} />
          <Figure label="Reversed" value={data.itcReversed.igstAmount} />
        </div>
        <p className="mt-3 text-xs text-zinc-500">
          Credit reversal (table 4B) reads zero because eligibility is not yet
          recorded per purchase. If you have blocked credits under section
          17(5), this overstates your credit — check it before filing.
        </p>
      </Section>

      <Section title="6.1 — Tax payable after credit">
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-sm">
          <Figure label="IGST" value={data.payable.igstAmount} />
          <Figure label="CGST" value={data.payable.cgstAmount} />
          <Figure label="SGST" value={data.payable.sgstAmount} />
          <Figure label="Cess" value={data.payable.cessAmount} />
        </div>
        <p className="mt-3 text-xs text-zinc-500">
          Head-wise, without cross-utilisation: the portal lets IGST credit
          offset CGST and then SGST, which changes the cash split but not the
          total. It does that at filing.
        </p>
      </Section>

      <Section title="Credit carried forward">
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-sm">
          <Figure label="IGST" value={data.creditBalance.igstAmount} />
          <Figure label="CGST" value={data.creditBalance.cgstAmount} />
          <Figure label="SGST" value={data.creditBalance.sgstAmount} />
          <Figure label="Cess" value={data.creditBalance.cessAmount} />
        </div>
        <p className="mt-3 text-xs text-zinc-500">
          Any balance from an earlier period is not included — that ledger lives
          at the portal.
        </p>
      </Section>
    </div>
  );
}

function InvoiceTable({ rows }: { rows: any[] }) {
  if (rows.length === 0) {
    return <p className="text-sm text-zinc-500">Nothing in this table.</p>;
  }
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="text-left text-zinc-400 border-b border-zinc-800">
          <th className="py-2">Document</th>
          <th className="py-2">Date</th>
          <th className="py-2">Party</th>
          <th className="py-2">GSTIN</th>
          <th className="py-2 text-right">Value</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={`${r.number}-${i}`} className="border-b border-zinc-900 text-zinc-200">
            <td className="py-2 font-mono text-xs">{r.number}</td>
            <td className="py-2">{formatDate(r.date)}</td>
            <td className="py-2">{r.recipientName ?? '—'}</td>
            <td className="py-2 font-mono text-xs">{r.recipientGstin ?? '—'}</td>
            <td className="py-2 text-right">{formatAmount(r.invoiceValue)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Figure({
  label,
  value,
  plain,
}: {
  label: string;
  value: unknown;
  plain?: boolean;
}) {
  return (
    <div>
      <p className="text-xs text-zinc-400">{label}</p>
      <p className="text-base font-semibold text-white mt-0.5">
        {plain ? String(value) : formatAmount(value as never)}
      </p>
    </div>
  );
}

function Section({
  title,
  children,
  onExport,
}: {
  title: string;
  children: React.ReactNode;
  onExport?: () => void;
}) {
  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-4">
      <div className="flex items-center justify-between mb-3">
        <h2 className="text-sm font-semibold text-white">{title}</h2>
        {onExport && (
          <button
            onClick={onExport}
            className="text-xs text-emerald-400 hover:text-emerald-300"
          >
            Export CSV
          </button>
        )}
      </div>
      <div className="overflow-x-auto">{children}</div>
    </div>
  );
}
