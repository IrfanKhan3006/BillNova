'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import SidebarLayout from '../components/SidebarLayout';
import { api } from '../lib/api';
import { FileText, Search, Printer, Receipt, CalendarRange, X, Download, Pencil, Ban } from 'lucide-react';
import { toast } from '../store/uiStore';
import { useAuthStore } from '../store/authStore';
import { partyLabels } from '../lib/labels';
import { downloadCsv, csvDate, csvAmount } from '../lib/exportCsv';

interface Invoice {
  id: string;
  invoiceNumber: string;
  date: string;
  status: string;
  subTotal: number;
  taxAmount: number;
  discountAmount: number;
  totalAmount: number;
  amountPaid: number;
  amountDue: number;
  isAdvance?: boolean;
  advanceConverted?: boolean;
  cancelReason?: string | null;
  cancelledAt?: string | null;
  customer: { name: string; gstin?: string | null; phone?: string | null } | null;
}

const inr = (v: number) =>
  new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(v);

const STATUS_STYLE: Record<string, string> = {
  PAID: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
  PARTIAL: 'bg-amber-500/10 text-amber-600 dark:text-amber-400',
  OVERDUE: 'bg-rose-500/10 text-rose-600 dark:text-rose-400',
};

const inputClass =
  'rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 px-2.5 py-2 text-xs text-zinc-900 dark:text-white focus:border-emerald-500 focus:outline-none';

export default function InvoicesPage() {
  const { user } = useAuthStore();
  const L = partyLabels(user?.tenant);
  // USER role can only view and print bills.
  const isUser = user?.role === 'USER';
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');

  // Cancelling asks for a reason, so a VOID bill is never unexplained.
  const [cancelTarget, setCancelTarget] = useState<Invoice | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelling, setCancelling] = useState(false);

  const submitCancel = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cancelTarget) return;
    setCancelling(true);
    try {
      const updated = await api.patch(`/invoices/${cancelTarget.id}/cancel`, {
        reason: cancelReason.trim(),
      });
      setInvoices((prev) =>
        prev.map((i) => (i.id === updated.id ? { ...i, ...updated } : i)),
      );
      toast.success(`${cancelTarget.invoiceNumber} cancelled.`);
      setCancelTarget(null);
      setCancelReason('');
    } catch (err: any) {
      toast.error(err.message || 'Could not cancel this bill.');
    } finally {
      setCancelling(false);
    }
  };

  // Debounce search so we don't hit the API on every keystroke.
  useEffect(() => {
    const t = setTimeout(async () => {
      try {
        setLoading(true);
        const params = new URLSearchParams();
        if (search.trim()) params.set('search', search.trim());
        if (from) params.set('from', from);
        if (to) params.set('to', to);
        setInvoices(await api.get(`/invoices?${params.toString()}`));
        setError(null);
      } catch (err: any) {
        setError(err.message || 'Failed to load invoices.');
      } finally {
        setLoading(false);
      }
    }, 300);
    return () => clearTimeout(t);
  }, [search, from, to]);

  const total = invoices.reduce((sum, inv) => sum + inv.totalAmount, 0);

  const handleDownload = () => {
    downloadCsv(
      `invoices-${new Date().toISOString().split('T')[0]}.csv`,
      ['Invoice No', 'Date', 'Customer', 'Customer GSTIN', 'Phone', 'Type', 'Status', 'Taxable Amount', 'Discount', 'GST', 'Grand Total', 'Paid', 'Due'],
      invoices.map((inv) => [
        inv.invoiceNumber,
        csvDate(inv.date),
        inv.customer?.name,
        inv.customer?.gstin,
        inv.customer?.phone,
        inv.isAdvance ? 'Advance' : 'Tax Invoice',
        inv.status,
        csvAmount(inv.subTotal),
        csvAmount(inv.discountAmount),
        csvAmount(inv.taxAmount),
        csvAmount(inv.totalAmount),
        csvAmount(inv.amountPaid),
        csvAmount(inv.amountDue),
      ]),
    );
  };

  return (
    <SidebarLayout>
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h1 className="flex items-center gap-2 text-3xl font-extrabold text-zinc-900 dark:text-white tracking-tight">
              <FileText className="h-7 w-7 text-emerald-500" /> Invoices
            </h1>
            <p className="mt-1 text-zinc-500 dark:text-zinc-400 text-sm">All invoices of the business. Open any invoice to view or print it.</p>
          </div>
          <div className="flex items-center gap-2 self-start">
          <button
            onClick={handleDownload}
            disabled={invoices.length === 0}
            className="inline-flex items-center gap-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-4 py-2.5 text-xs font-bold text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-50 transition"
          >
            <Download className="h-4 w-4" /> Download Excel
          </button>
          <Link
            href="/billing"
            className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 px-4 py-2.5 text-xs font-bold text-zinc-950 transition"
          >
            <Receipt className="h-4 w-4" /> Create New Invoice
          </Link>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="relative w-full max-w-sm">
            <Search className="absolute left-3 top-2.5 h-4 w-4 text-zinc-400" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search invoice no. or customer name..."
              className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 py-2 pl-9 pr-3 text-sm text-zinc-900 dark:text-white placeholder-zinc-400 focus:border-emerald-500 focus:outline-none"
            />
          </div>
          <div className="flex items-center gap-2 text-xs font-semibold text-zinc-500">
            <CalendarRange className="h-4 w-4 text-zinc-400" />
            <input type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} className={inputClass} aria-label="From date" />
            <span>to</span>
            <input type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} className={inputClass} aria-label="To date" />
            {(from || to || search) && (
              <button
                onClick={() => {
                  setFrom('');
                  setTo('');
                  setSearch('');
                }}
                className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-zinc-500 hover:text-zinc-900 dark:hover:text-white"
              >
                <X className="h-3.5 w-3.5" /> Clear
              </button>
            )}
          </div>
        </div>

        <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/30 shadow-sm dark:shadow-none overflow-hidden">
          <div className="flex items-center justify-between border-b border-zinc-200 dark:border-zinc-800 px-6 py-3 text-xs text-zinc-500">
            <span>{invoices.length} invoices</span>
            <span>
              Total: <span className="font-bold text-zinc-900 dark:text-white">{inr(total)}</span>
            </span>
          </div>
          {error ? (
            <p className="py-10 text-center text-sm text-red-500">{error}</p>
          ) : loading && invoices.length === 0 ? (
            <div className="flex h-40 items-center justify-center">
              <div className="h-8 w-8 animate-spin rounded-full border-4 border-t-emerald-500 border-zinc-300 dark:border-zinc-800" />
            </div>
          ) : invoices.length === 0 ? (
            <p className="py-12 text-center text-sm text-zinc-500">No invoices found.</p>
          ) : (
            <div className={`overflow-x-auto ${loading ? 'opacity-60' : ''}`}>
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-zinc-200 dark:border-zinc-800 text-xs uppercase tracking-wider text-zinc-500">
                    <th className="py-3 pl-6">Invoice</th>
                    <th className="py-3">Date</th>
                    <th className="py-3">{L.party}</th>
                    <th className="py-3">Status</th>
                    <th className="py-3 text-right">Amount</th>
                    <th className="py-3 text-right">Due</th>
                    <th className="py-3 pr-6 text-right" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800/60">
                  {invoices.map((inv) => (
                    <tr key={inv.id} className="text-zinc-700 dark:text-zinc-300">
                      <td className="py-3 pl-6 font-mono font-bold text-zinc-900 dark:text-white">
                        {inv.invoiceNumber}
                        {inv.isAdvance && <span className="ml-1.5 text-[9px] font-bold uppercase text-amber-500">adv</span>}
                      </td>
                      <td className="py-3">{new Date(inv.date).toLocaleDateString('en-IN')}</td>
                      <td className="py-3">{inv.customer?.name || '—'}</td>
                      <td className="py-3">
                        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${STATUS_STYLE[inv.status] || 'bg-zinc-500/10 text-zinc-500'}`}>
                          {inv.status}
                        </span>
                        {inv.status === 'VOID' && inv.cancelReason && (
                          <p
                            className="mt-1 max-w-[220px] truncate text-[10px] text-zinc-500"
                            title={`${inv.cancelReason}${inv.cancelledAt ? ` — ${new Date(inv.cancelledAt).toLocaleDateString('en-IN')}` : ''}`}
                          >
                            {inv.cancelReason}
                          </p>
                        )}
                      </td>
                      <td className="py-3 text-right font-semibold text-zinc-900 dark:text-white">{inr(inv.totalAmount)}</td>
                      <td className="py-3 text-right">{inr(inv.amountDue || 0)}</td>
                      <td className="py-3 pr-6 text-right whitespace-nowrap">
                        {!isUser && !inv.advanceConverted && inv.status !== 'VOID' && (
                          <Link
                            href={`/billing?editInvoiceId=${inv.id}`}
                            className="mr-2 inline-flex items-center gap-1 rounded-lg border border-purple-200 dark:border-purple-500/30 px-2.5 py-1 text-xs font-semibold text-purple-700 dark:text-purple-300 hover:bg-purple-50 dark:hover:bg-purple-500/10"
                          >
                            <Pencil className="h-3.5 w-3.5" /> Edit
                          </Link>
                        )}
                        {!isUser &&
                          !inv.advanceConverted &&
                          inv.status !== 'VOID' &&
                          (inv.amountPaid || 0) === 0 && (
                            <button
                              type="button"
                              onClick={() => {
                                setCancelTarget(inv);
                                setCancelReason('');
                              }}
                              className="mr-2 inline-flex items-center gap-1 rounded-lg border border-rose-200 dark:border-rose-500/30 px-2.5 py-1 text-xs font-semibold text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-500/10"
                            >
                              <Ban className="h-3.5 w-3.5" /> Cancel
                            </button>
                          )}
                        <Link
                          href={`/billing?invoiceId=${inv.id}`}
                          className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 dark:border-zinc-700 px-2.5 py-1 text-xs font-semibold hover:bg-zinc-100 dark:hover:bg-zinc-800"
                        >
                          <Printer className="h-3.5 w-3.5" /> View / Print
                        </Link>
                        <Link
                          href={`/billing?invoiceId=${inv.id}&download=1`}
                          title={`Download ${inv.invoiceNumber}.pdf`}
                          className="ml-2 inline-flex items-center rounded-lg border border-blue-200 dark:border-blue-500/30 px-2 py-1 text-blue-700 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-500/10"
                        >
                          <Download className="h-3.5 w-3.5" />
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {/* Cancel bill — the reason is required, and stays on the record */}
      {cancelTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="w-full max-w-md rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 shadow-xl">
            <div className="flex items-center justify-between border-b border-zinc-200 dark:border-zinc-800 px-5 py-4">
              <h3 className="text-sm font-bold text-zinc-900 dark:text-white">
                Cancel {cancelTarget.invoiceNumber}
              </h3>
              <button
                type="button"
                onClick={() => setCancelTarget(null)}
                className="text-zinc-400 hover:text-zinc-900 dark:hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={submitCancel} className="space-y-4 p-5">
              <p className="text-xs text-zinc-500">
                The bill keeps its number but stops counting in sales and reports.
                This cannot be undone.
              </p>
              <div>
                <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                  Reason for cancelling *
                </label>
                <textarea
                  required
                  minLength={3}
                  maxLength={500}
                  rows={3}
                  value={cancelReason}
                  onChange={(e) => setCancelReason(e.target.value)}
                  placeholder="e.g. Billed to the wrong patient"
                  className="mt-1.5 block w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 px-3 py-2 text-sm text-zinc-900 dark:text-white focus:border-emerald-500 focus:outline-none"
                />
                <p className="mt-1 text-[10px] text-zinc-500">
                  Shown against this bill from now on, so anyone who opens it later knows why.
                </p>
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setCancelTarget(null)}
                  className="rounded-lg border border-zinc-200 dark:border-zinc-700 px-3 py-2 text-xs font-semibold text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                >
                  Keep the bill
                </button>
                <button
                  type="submit"
                  disabled={cancelling || cancelReason.trim().length < 3}
                  className="rounded-lg bg-rose-600 px-3 py-2 text-xs font-bold text-white hover:bg-rose-700 disabled:opacity-50"
                >
                  {cancelling ? 'Cancelling...' : 'Cancel this bill'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </SidebarLayout>
  );
}
