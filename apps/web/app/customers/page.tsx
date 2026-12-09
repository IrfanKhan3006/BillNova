'use client';

import React, { useEffect, useState } from 'react';
import SidebarLayout from '../components/SidebarLayout';
import { api } from '../lib/api';
import {
  Search,
  Plus,
  User,
  Phone,
  Mail,
  Building,
  FileText,
  CreditCard,
  Trash2,
  Edit2,
  X,
  AlertCircle,
  Printer,
  MessageSquare,
} from 'lucide-react';
import { toast, showConfirm } from '../store/uiStore';
import { useAuthStore } from '../store/authStore';
import { partyLabels, patientSummary, GENDER_OPTIONS } from '../lib/labels';
import {
  GST_STATE_OPTIONS,
  describeStateCode,
  stateCodeFromGstinInput,
} from '../lib/gstStates';

interface Customer {
  id: string;
  name: string;
  email?: string;
  phone?: string;
  address?: string;
  gstin?: string;
  stateCode?: string;
  notes?: string;
  age?: number | null;
  gender?: string | null;
  outstandingBalance: number;
}

interface CustomerComment {
  id: string;
  body: string;
  createdAt: string;
  authorName?: string | null;
}

interface LedgerItem {
  id: string;
  date: string;
  type: 'INVOICE' | 'PAYMENT';
  reference: string;
  amount: number;
  status: string;
  description: string;
  runningBalance: number;
}

export default function CustomersPage() {
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null);
  const [comments, setComments] = useState<CustomerComment[]>([]);
  const [commentDraft, setCommentDraft] = useState('');
  const [commentSaving, setCommentSaving] = useState(false);
  const [isCommentHistoryOpen, setIsCommentHistoryOpen] = useState(false);
  const { user } = useAuthStore();
  const L = partyLabels(user?.tenant);

  const [ledger, setLedger] = useState<LedgerItem[]>([]);
  
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Modal States
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [modalMode, setModalMode] = useState<'create' | 'edit'>('create');
  const [form, setForm] = useState({
    id: '',
    name: '',
    email: '',
    phone: '',
    address: '',
    gstin: '',
    stateCode: '',
    age: '',
    gender: '',
    outstandingBalance: 0,
  });

  const loadCustomers = async (searchVal = '') => {
    try {
      setLoading(true);
      const data = await api.get('/customers', { search: searchVal });
      setCustomers(data);
      if (data.length > 0 && !selectedCustomer) {
        setSelectedCustomer(data[0]);
      }
    } catch (err: any) {
      setError(err.message || 'Failed to load customers.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadCustomers();
  }, []);

  const loadLedger = async (customerId: string) => {
    try {
      setLedgerLoading(true);
      const res = await api.get(`/customers/${customerId}/ledger`);
      setLedger(res.ledger || []);
    } catch (err: any) {
      console.error('Failed to load ledger', err);
    } finally {
      setLedgerLoading(false);
    }
  };

  const loadComments = async (customerId: string) => {
    try {
      const res = await api.get(`/customers/${customerId}/comments`);
      setComments(Array.isArray(res) ? res : []);
    } catch (err: any) {
      console.error('Failed to load comments', err);
      setComments([]);
    }
  };

  useEffect(() => {
    if (selectedCustomer) {
      loadLedger(selectedCustomer.id);
      loadComments(selectedCustomer.id);
      setCommentDraft('');
    } else {
      setLedger([]);
      setComments([]);
    }
  }, [selectedCustomer]);

  const handleAddComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCustomer) return;
    const body = commentDraft.trim();
    if (!body) return;

    try {
      setCommentSaving(true);
      const created = await api.post(`/customers/${selectedCustomer.id}/comments`, { body });
      setComments((prev) => [created, ...prev]);
      setCommentDraft('');
      toast.success('Comment added.');
    } catch (err: any) {
      toast.error(err.message || 'Could not add the comment.');
    } finally {
      setCommentSaving(false);
    }
  };

  const handleDeleteComment = async (commentId: string) => {
    if (!selectedCustomer) return;
    const ok = await showConfirm({
      title: 'Delete comment',
      message: 'This comment will be removed from the customer history.',
      confirmText: 'Delete',
      danger: true,
    });
    if (!ok) return;

    try {
      await api.delete(`/customers/${selectedCustomer.id}/comments/${commentId}`);
      setComments((prev) => prev.filter((c) => c.id !== commentId));
      toast.success('Comment deleted.');
    } catch (err: any) {
      toast.error(err.message || 'Could not delete the comment.');
    }
  };

  const formatCommentDate = (value: string) =>
    new Date(value).toLocaleString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });

  const handleSearchChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    setSearch(val);
    loadCustomers(val);
  };

  const openCreateModal = () => {
    setModalMode('create');
    setForm({
      id: '',
      name: '',
      email: '',
      phone: '',
      address: '',
      gstin: '',
      stateCode: '',
      age: '',
      gender: '',
      outstandingBalance: 0,
    });
    setIsModalOpen(true);
  };

  const openEditModal = (c: Customer) => {
    setModalMode('edit');
    setForm({
      id: c.id,
      name: c.name,
      email: c.email || '',
      phone: c.phone || '',
      address: c.address || '',
      gstin: c.gstin || '',
      stateCode: c.stateCode || '',
      age: c.age ? String(c.age) : '',
      gender: c.gender || '',
      outstandingBalance: c.outstandingBalance,
    });
    setIsModalOpen(true);
  };

  const handleModalSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const { id, age, gender, ...rest } = form;
      // Empty inputs must be omitted: the API validates age as an integer and
      // gender against a fixed list, so '' would be rejected.
      const payload: Record<string, unknown> = { ...rest };
      const parsedAge = parseInt(String(age), 10);
      payload.age = Number.isFinite(parsedAge) && parsedAge > 0 ? parsedAge : null;
      payload.gender = gender || null;
      if (modalMode === 'create') {
        const newCustomer = await api.post('/customers', payload);
        setCustomers((prev) => [newCustomer, ...prev]);
        setSelectedCustomer(newCustomer);
        toast.success(`${L.party} "${newCustomer.name}" created successfully!`);
      } else {
        const updated = await api.patch(`/customers/${form.id}`, payload);
        setCustomers((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
        setSelectedCustomer(updated);
        toast.success(`${L.party} "${updated.name}" updated successfully!`);
      }
      setIsModalOpen(false);
    } catch (err: any) {
      toast.error(err.message || 'Action failed.');
    }
  };

  const handleDelete = async (id: string) => {
    const ok = await showConfirm({
      title: 'Delete Customer',
      message: 'Are you sure you want to delete this customer? This will remove customer records.',
      confirmText: 'Delete Customer',
      danger: true,
    });
    if (!ok) return;

    try {
      await api.delete(`/customers/${id}`);
      setCustomers((prev) => prev.filter((c) => c.id !== id));
      if (selectedCustomer?.id === id) {
        setSelectedCustomer(null);
      }
      toast.success('Customer deleted successfully.');
    } catch (err: any) {
      toast.error(err.message || 'Failed to delete customer.');
    }
  };

  const formatCurrency = (val: number) => {
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
    }).format(Number(val) || 0);
  };

  return (
    <SidebarLayout>
      <div className="space-y-6 h-[85vh] flex flex-col">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 shrink-0">
          <div>
            <h1 className="text-3xl font-extrabold text-white tracking-tight">Customer Management</h1>
            <p className="mt-1 text-zinc-400 text-sm">Add customers, view invoices ledger, and track outstanding ledger balances.</p>
          </div>
          <button
            onClick={openCreateModal}
            className="flex items-center justify-center gap-2 rounded-lg bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-zinc-950 hover:bg-emerald-400 transition"
          >
            <Plus className="h-4.5 w-4.5" />
            <span>{L.addParty}</span>
          </button>
        </div>

        {/* Content Box */}
        <div className="flex-1 grid grid-cols-1 md:grid-cols-3 gap-6 overflow-hidden min-h-0">
          {/* Customers List Sidebar (1/3 columns) */}
          <div className="md:col-span-1 rounded-2xl border border-zinc-800 bg-zinc-900/10 flex flex-col overflow-hidden">
            {/* Search Input */}
            <div className="p-4 border-b border-zinc-800 shrink-0">
              <div className="relative">
                <Search className="absolute left-3 top-3 h-4 w-4 text-zinc-500" />
                <input
                  type="text"
                  placeholder="Search name, phone, email..."
                  value={search}
                  onChange={handleSearchChange}
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 pl-10 pr-4 py-2 text-sm text-white placeholder-zinc-500 focus:border-emerald-500 focus:outline-none"
                />
              </div>
            </div>

            {/* List */}
            <div className="flex-1 overflow-y-auto divide-y divide-zinc-800/50">
              {loading ? (
                <div className="py-12 flex justify-center">
                  <div className="h-6 w-6 animate-spin rounded-full border-2 border-t-emerald-500 border-zinc-800" />
                </div>
              ) : customers.length > 0 ? (
                customers.map((c) => (
                  <div
                    key={c.id}
                    onClick={() => setSelectedCustomer(c)}
                    className={`p-4 cursor-pointer transition ${
                      selectedCustomer?.id === c.id
                        ? 'bg-emerald-500/10 text-white'
                        : 'hover:bg-zinc-800/20 text-zinc-300'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <h4 className="font-semibold text-sm truncate max-w-[150px]">{c.name}</h4>
                      <span
                        className={`text-xs font-bold ${
                          c.outstandingBalance > 0 ? 'text-red-400' : 'text-emerald-450 text-emerald-400'
                        }`}
                      >
                        {formatCurrency(c.outstandingBalance)}
                      </span>
                    </div>
                    <div className="flex items-center gap-1 mt-1 text-[11px] text-zinc-500">
                      <Phone className="h-3 w-3" />
                      <span>{c.phone || 'No Phone'}</span>
                    </div>
                  </div>
                ))
              ) : (
                <div className="py-12 text-center text-zinc-500 text-sm">No {L.partyLower}s found.</div>
              )}
            </div>
          </div>

          {/* Customer Ledger & Details View (2/3 columns) */}
          <div className="md:col-span-2 rounded-2xl border border-zinc-800 bg-zinc-900/10 flex flex-col overflow-hidden">
            {selectedCustomer ? (
              <>
                {/* Selected Customer Header */}
                <div className="p-6 border-b border-zinc-800 bg-zinc-900/30 flex flex-col sm:flex-row justify-between gap-4 shrink-0">
                  <div className="space-y-1">
                    <h2 className="text-xl font-bold text-white">{selectedCustomer.name}</h2>
                    <div className="flex flex-wrap items-center gap-4 text-xs text-zinc-400">
                      {selectedCustomer.phone && (
                        <span className="flex items-center gap-1">
                          <Phone className="h-3.5 w-3.5 text-zinc-500" />
                          {selectedCustomer.phone}
                        </span>
                      )}
                      {selectedCustomer.email && (
                        <span className="flex items-center gap-1">
                          <Mail className="h-3.5 w-3.5 text-zinc-500" />
                          {selectedCustomer.email}
                        </span>
                      )}
                      {selectedCustomer.stateCode && (
                        <p className="text-xs text-zinc-400">
                          State:{' '}
                          <span className="text-zinc-200 font-semibold">
                            {describeStateCode(selectedCustomer.stateCode)}
                          </span>
                        </p>
                      )}
                      {selectedCustomer.gstin && (
                        <span className="flex items-center gap-1">
                          <Building className="h-3.5 w-3.5 text-zinc-500" />
                          GST: <span className="uppercase text-emerald-400 font-semibold">{selectedCustomer.gstin}</span>
                        </span>
                      )}
                      {L.isClinic && patientSummary(selectedCustomer) && (
                        <span className="flex items-center gap-1 text-zinc-300 font-semibold">
                          {patientSummary(selectedCustomer)}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-3">
                    <button
                      onClick={() => openEditModal(selectedCustomer)}
                      className="p-2 bg-zinc-800 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-700 transition"
                      title={`Edit ${L.party}`}
                    >
                      <Edit2 className="h-4 w-4" />
                    </button>
                    <button
                      onClick={() => handleDelete(selectedCustomer.id)}
                      className="p-2 bg-red-500/10 border border-red-500/20 rounded-lg text-red-400 hover:bg-red-500 hover:text-zinc-950 transition"
                      title={`Delete ${L.party}`}
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>

                {/* Ledger Log */}
                <div className="flex-1 overflow-y-auto p-6 space-y-6">
                  {/* Ledger Balance Card */}
                  <div className="rounded-xl border border-zinc-800 bg-zinc-950/50 p-4 flex items-center justify-between">
                    <div>
                      <p className="text-xs text-zinc-450 font-bold uppercase tracking-wider text-zinc-500">Net Account Balance</p>
                      <h3
                        className={`text-2xl font-black mt-1 ${
                          selectedCustomer.outstandingBalance > 0 ? 'text-red-400' : 'text-emerald-400'
                        }`}
                      >
                        {formatCurrency(selectedCustomer.outstandingBalance)}
                      </h3>
                    </div>
                    <span className="text-xs font-semibold px-2.5 py-1 rounded bg-zinc-800 text-zinc-300">
                      {selectedCustomer.outstandingBalance > 0 ? 'Payment Overdue' : 'Account Settled'}
                    </span>
                  </div>

                  {/* Comments */}
                  <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
                    <div className="flex items-center justify-between gap-3 mb-3">
                      <h3 className="text-sm font-bold text-white flex items-center gap-2">
                        <MessageSquare className="h-4 w-4 text-zinc-500" />
                        Comments
                        {comments.length > 0 && (
                          <span className="text-xs font-semibold text-zinc-500">({comments.length})</span>
                        )}
                      </h3>
                      {comments.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setIsCommentHistoryOpen(true)}
                          className="text-xs font-semibold text-emerald-400 hover:text-emerald-300"
                        >
                          View full history
                        </button>
                      )}
                    </div>

                    <form onSubmit={handleAddComment} className="flex flex-col gap-2">
                      <textarea
                        rows={2}
                        value={commentDraft}
                        onChange={(e) => setCommentDraft(e.target.value)}
                        placeholder="Write a comment about this customer..."
                        className="block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-white focus:outline-none focus:border-emerald-500"
                      />
                      <div className="flex justify-end">
                        <button
                          type="submit"
                          disabled={commentSaving || !commentDraft.trim()}
                          className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-500 disabled:opacity-40 disabled:cursor-not-allowed transition"
                        >
                          {commentSaving ? 'Adding...' : 'Add Comment'}
                        </button>
                      </div>
                    </form>

                    {comments.length === 0 ? (
                      <p className="mt-3 text-xs text-zinc-500">No comments yet.</p>
                    ) : (
                      <ul className="mt-3 space-y-3">
                        {comments.slice(0, 3).map((c) => (
                          <li key={c.id} className="border-l-2 border-zinc-800 pl-3">
                            <p className="text-sm text-zinc-200 whitespace-pre-wrap">{c.body}</p>
                            <p className="mt-0.5 text-[11px] text-zinc-500">
                              {formatCommentDate(c.createdAt)}
                              {c.authorName ? ` · ${c.authorName}` : ''}
                            </p>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>

                  {/* Ledger History List */}
                  <div>
                    <h3 className="text-sm font-bold text-white mb-4">Ledger Statement</h3>
                    {ledgerLoading ? (
                      <div className="py-6 flex justify-center">
                        <div className="h-6 w-6 animate-spin rounded-full border-2 border-t-emerald-500 border-zinc-800" />
                      </div>
                    ) : ledger.length > 0 ? (
                      <div className="border border-zinc-800 rounded-xl overflow-hidden">
                        <table className="w-full text-left text-sm border-collapse bg-zinc-900/10">
                          <thead>
                            <tr className="bg-zinc-900/50 text-zinc-400 text-xs font-bold border-b border-zinc-800 uppercase">
                              <th className="p-3">Date</th>
                              <th className="p-3">Type</th>
                              <th className="p-3">Reference</th>
                              <th className="p-3 text-right">Debit (Inv)</th>
                              <th className="p-3 text-right">Credit (Pmt)</th>
                              <th className="p-3 text-right">Balance</th>
                              <th className="p-3 text-right">Action</th>
                            </tr>
                          </thead>
                          <tbody>
                            {ledger.map((item) => (
                              <tr key={item.id} className="border-b border-zinc-800/40 hover:bg-zinc-800/10">
                                <td className="p-3 text-xs text-zinc-400">
                                  {new Date(item.date).toLocaleDateString('en-IN', {
                                    day: '2-digit',
                                    month: 'short',
                                    year: '2-digit',
                                  })}
                                </td>
                                <td className="p-3">
                                  <span
                                    className={`inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full uppercase border ${
                                      item.type === 'INVOICE'
                                        ? 'bg-red-500/5 border-red-500/10 text-red-400'
                                        : 'bg-emerald-500/5 border-emerald-500/10 text-emerald-400'
                                    }`}
                                  >
                                    {item.type === 'INVOICE' ? (
                                      <FileText className="h-2.5 w-2.5" />
                                    ) : (
                                      <CreditCard className="h-2.5 w-2.5" />
                                    )}
                                    <span>{item.type}</span>
                                  </span>
                                </td>
                                <td className="p-3 font-mono text-xs text-white">{item.reference}</td>
                                <td className="p-3 text-right font-medium text-white">
                                  {item.type === 'INVOICE' ? formatCurrency(item.amount) : '-'}
                                </td>
                                <td className="p-3 text-right font-medium text-white">
                                  {item.type === 'PAYMENT' ? formatCurrency(item.amount) : '-'}
                                </td>
                                <td className="p-3 text-right font-bold text-white">
                                  {formatCurrency(item.runningBalance)}
                                </td>
                                <td className="p-3 text-right">
                                  {item.type === 'INVOICE' ? (
                                    <div className="flex justify-end gap-1.5">
                                      <a
                                        href={`/billing?cloneInvoiceId=${item.id}`}
                                        className="inline-flex items-center gap-1 text-[10px] text-zinc-400 hover:text-emerald-400 font-semibold bg-zinc-800/40 hover:bg-zinc-800 border border-zinc-800/60 hover:border-emerald-500/20 px-2 py-0.5 rounded-md transition-all"
                                        title="Edit (Copy to form)"
                                      >
                                        <Edit2 className="h-2.5 w-2.5" />
                                        <span>Edit</span>
                                      </a>
                                      <a
                                        href={`/billing?invoiceId=${item.id}`}
                                        className="inline-flex items-center gap-1 text-[10px] text-zinc-400 hover:text-blue-400 font-semibold bg-zinc-800/40 hover:bg-zinc-800 border border-zinc-800/60 hover:border-blue-500/20 px-2 py-0.5 rounded-md transition-all"
                                        title="Print Invoice"
                                      >
                                        <Printer className="h-2.5 w-2.5" />
                                        <span>Print</span>
                                      </a>
                                    </div>
                                  ) : (
                                    <span className="text-zinc-600">-</span>
                                  )}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <div className="py-8 text-center text-zinc-550 border border-zinc-800 border-dashed rounded-xl text-sm text-zinc-500">
                        No transactions registered for this customer account.
                      </div>
                    )}
                  </div>
                </div>
              </>
            ) : (
              <div className="flex-1 flex flex-col items-center justify-center text-center p-8 text-zinc-500">
                <User className="h-12 w-12 text-zinc-700 mb-3" />
                <h3 className="font-semibold text-lg text-zinc-400">No Customer Selected</h3>
                <p className="text-sm mt-1">Select a customer from the side list to view their ledger detail statements.</p>
              </div>
            )}
          </div>
        </div>

        {/* Create/Edit Modal */}
        {isModalOpen && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
            <div className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900 p-6 shadow-2xl">
              <div className="flex items-center justify-between mb-6">
                <h3 className="text-lg font-bold text-white">
                  {modalMode === 'create' ? `Add New ${L.party}` : `Edit ${L.party} Details`}
                </h3>
                <button onClick={() => setIsModalOpen(false)} className="text-zinc-400 hover:text-white">
                  <X className="h-5 w-5" />
                </button>
              </div>

              <form onSubmit={handleModalSubmit} className="space-y-4">
                <div>
                  <label className="block text-xs font-semibold text-zinc-300">{L.party} Name *</label>
                  <input
                    type="text"
                    required
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                    className="mt-1 block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-white focus:outline-none focus:border-emerald-500"
                    placeholder="e.g. Ramesh Kumar"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-zinc-300">Phone Number</label>
                  <input
                    type="text"
                    value={form.phone}
                    onChange={(e) => setForm({ ...form, phone: e.target.value })}
                    className="mt-1 block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-white focus:outline-none focus:border-emerald-500"
                    placeholder="e.g. 9876543210"
                  />
                </div>

                {L.isClinic && (
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-semibold text-zinc-300">Age</label>
                      <input
                        type="number"
                        min={0}
                        max={150}
                        value={form.age}
                        onChange={(e) => setForm({ ...form, age: e.target.value })}
                        className="mt-1 block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-white focus:outline-none focus:border-emerald-500"
                        placeholder="e.g. 32"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-zinc-300">Gender</label>
                      <select
                        value={form.gender}
                        onChange={(e) => setForm({ ...form, gender: e.target.value })}
                        className="mt-1 block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-white focus:outline-none focus:border-emerald-500"
                      >
                        <option value="">Not specified</option>
                        {GENDER_OPTIONS.map((g) => (
                          <option key={g.value} value={g.value}>{g.label}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}

                <div>
                  <label className="block text-xs font-semibold text-zinc-300">Email Address</label>
                  <input
                    type="email"
                    value={form.email}
                    onChange={(e) => setForm({ ...form, email: e.target.value })}
                    className="mt-1 block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-white focus:outline-none focus:border-emerald-500"
                    placeholder="ramesh@gmail.com"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-zinc-300">GSTIN (Optional)</label>
                  <input
                    type="text"
                    maxLength={15}
                    value={form.gstin}
                    onChange={(e) => {
                      // Fill the place of supply from the GSTIN as it is typed.
                      // This is the only reason most parties will ever have a
                      // state code: nobody fills in a second field by choice,
                      // and an empty place of supply is what stops a GST
                      // return being filed at all. An explicit choice is never
                      // overwritten -- the place of supply is where the goods
                      // went, which is not always the registration state.
                      const gstin = e.target.value;
                      const derived = stateCodeFromGstinInput(gstin);
                      setForm((prev) => ({
                        ...prev,
                        gstin,
                        stateCode:
                          derived && !prev.stateCode ? derived : prev.stateCode,
                      }));
                    }}
                    className="mt-1 block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-white focus:outline-none focus:border-emerald-500 uppercase"
                    placeholder="e.g. 07AAAAA1111A1Z1"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-zinc-300">
                    State / Place of Supply
                  </label>
                  <select
                    value={form.stateCode}
                    onChange={(e) =>
                      setForm({ ...form, stateCode: e.target.value })
                    }
                    className="mt-1 block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-white focus:outline-none focus:border-emerald-500"
                  >
                    <option value="">Not set</option>
                    {GST_STATE_OPTIONS.map((state) => (
                      <option key={state.code} value={state.code}>
                        {state.name} ({state.code})
                      </option>
                    ))}
                  </select>
                  <p className="mt-1 text-[11px] text-zinc-500">
                    Decides CGST + SGST or IGST on their bills, and which GST
                    return they appear in. Filled from the GSTIN automatically.
                  </p>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-zinc-300">Billing Address</label>
                  <input
                    type="text"
                    value={form.address}
                    onChange={(e) => setForm({ ...form, address: e.target.value })}
                    className="mt-1 block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-white focus:outline-none focus:border-emerald-500"
                    placeholder="e.g. Sector-15, Rohini, New Delhi"
                  />
                </div>

                {modalMode === 'create' && (
                  <div>
                    <label className="block text-xs font-semibold text-zinc-300">Opening Outstanding Balance (INR)</label>
                    <input
                      type="number"
                      value={form.outstandingBalance}
                      onChange={(e) => setForm({ ...form, outstandingBalance: parseFloat(e.target.value) || 0 })}
                      className="mt-1 block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-white focus:outline-none focus:border-emerald-500"
                      placeholder="0"
                    />
                  </div>
                )}

                <div className="flex justify-end gap-3 pt-4 border-t border-zinc-800">
                  <button
                    type="button"
                    onClick={() => setIsModalOpen(false)}
                    className="rounded-lg bg-zinc-850 hover:bg-zinc-800 text-zinc-300 px-4 py-2 text-sm font-semibold"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="rounded-lg bg-emerald-500 hover:bg-emerald-400 text-zinc-950 px-4 py-2 text-sm font-semibold"
                  >
                    Save Customer
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* Comment history modal */}
        {isCommentHistoryOpen && selectedCustomer && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
            <div className="w-full max-w-lg max-h-[80vh] flex flex-col rounded-2xl border border-zinc-800 bg-zinc-900 shadow-2xl">
              <div className="flex items-start justify-between gap-4 border-b border-zinc-800 p-5">
                <div>
                  <h2 className="text-lg font-bold text-white">Comment History</h2>
                  <p className="text-xs text-zinc-500 mt-0.5">
                    {selectedCustomer.name} · {comments.length} comment{comments.length === 1 ? '' : 's'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setIsCommentHistoryOpen(false)}
                  className="p-1.5 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-800"
                  aria-label="Close comment history"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="flex-1 overflow-y-auto p-5">
                {comments.length === 0 ? (
                  <p className="text-sm text-zinc-500">No comments yet.</p>
                ) : (
                  <ol className="relative border-l border-zinc-800 pl-5 space-y-5">
                    {comments.map((c) => (
                      <li key={c.id} className="relative">
                        <span className="absolute -left-[26px] top-1.5 h-2.5 w-2.5 rounded-full bg-emerald-500" />
                        <div className="flex items-start justify-between gap-3">
                          <p className="text-xs font-semibold text-zinc-400">
                            {formatCommentDate(c.createdAt)}
                            {c.authorName ? ` · ${c.authorName}` : ''}
                          </p>
                          <button
                            type="button"
                            onClick={() => handleDeleteComment(c.id)}
                            className="text-zinc-600 hover:text-red-400"
                            title="Delete comment"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                        <p className="mt-1 text-sm text-zinc-200 whitespace-pre-wrap">{c.body}</p>
                      </li>
                    ))}
                  </ol>
                )}
              </div>

              <form onSubmit={handleAddComment} className="border-t border-zinc-800 p-5 flex flex-col gap-2">
                <textarea
                  rows={2}
                  value={commentDraft}
                  onChange={(e) => setCommentDraft(e.target.value)}
                  placeholder="Add another comment..."
                  className="block w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-white focus:outline-none focus:border-emerald-500"
                />
                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={commentSaving || !commentDraft.trim()}
                    className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-500 disabled:opacity-40 disabled:cursor-not-allowed transition"
                  >
                    {commentSaving ? 'Adding...' : 'Add Comment'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}
      </div>
    </SidebarLayout>
  );
}
