'use client';

/**
 * Banking — accounts, reconciliation and cheques (roadmap Phase 3).
 *
 * THE DESIGN RULE ON THIS PAGE: it never lets the books and the bank pretend
 * to be the same thing.
 *
 * Three places where that shows:
 *
 * 1. Reconciliation puts the book balance and the bank's own closing balance
 *    side by side and shows the difference *with its explanation attached* —
 *    the unmatched lines. A difference is not an error. A cheque issued but
 *    not presented makes the two differ correctly, and a screen that coloured
 *    every difference red would teach people to ignore the colour.
 *
 * 2. Matching a line is labelled as what it is: saying "this bank line is
 *    that entry". It writes no journal row, and the page says so, because a
 *    user who thinks matching posts something will match things to make a
 *    balance move and be confused when it does not.
 *
 * 3. A post-dated cheque is shown as held, not as money. It carries no
 *    amount in the balances, and the list says plainly that it has not
 *    touched the books. The day it comes due it moves into "due now", which
 *    is the single most valuable thing this page can tell anyone: a cheque
 *    in the drawer that could have been banked is money already earned and
 *    not collected.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import SidebarLayout from '../components/SidebarLayout';
import { api } from '../lib/api';
import { formatAmount, formatDate } from '../lib/accounting';

interface BankAccount {
  id: string;
  name: string;
  bankName?: string | null;
  accountNumber?: string | null;
  ifsc?: string | null;
  accountType: string;
  isDefault: boolean;
  isActive: boolean;
  balance: number;
  ledger: { code: string; name: string };
}

interface StatementLine {
  id: string;
  date: string;
  description: string;
  reference?: string | null;
  amount: number;
  balance?: number | null;
  status: string;
}

interface Summary {
  account: string;
  accountType: string;
  bookBalance: number;
  statementBalance: number | null;
  statementBalanceAsAt: string | null;
  difference: number | null;
  comparable: boolean;
  whyNotComparable?: string;
  unmatched: { count: number; amount: number };
  byStatus: Record<string, { count: number; amount: number }>;
}

interface Cheque {
  id: string;
  direction: string;
  chequeNumber: string;
  instrumentDate: string;
  amount: number;
  status: string;
  drawnOnBank?: string | null;
  clearedOn?: string | null;
  bounceReason?: string | null;
  isPostDated: boolean;
  dueNow?: boolean;
  customer?: { id: string; name: string } | null;
  vendor?: { id: string; name: string } | null;
}

const ACCOUNT_TYPES = [
  { id: 'CURRENT', label: 'Current' },
  { id: 'SAVINGS', label: 'Savings' },
  { id: 'OD', label: 'Overdraft' },
  { id: 'CC', label: 'Cash credit' },
];

const TABS = [
  { id: 'accounts', label: 'Accounts' },
  { id: 'reconcile', label: 'Reconciliation' },
  { id: 'cheques', label: 'Cheques & PDCs' },
] as const;

type Tab = (typeof TABS)[number]['id'];

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export default function BankingPage() {
  const [tab, setTab] = useState<Tab>('accounts');
  const [accounts, setAccounts] = useState<BankAccount[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadAccounts = useCallback(async () => {
    setError(null);
    try {
      setAccounts(await api.get('/banking/accounts'));
    } catch (e: any) {
      setError(e?.message || 'Could not load bank accounts.');
    }
  }, []);

  useEffect(() => {
    loadAccounts();
  }, [loadAccounts]);

  return (
    <SidebarLayout>
      <div className="p-6 max-w-7xl mx-auto">
        <div className="mb-6">
          <h1 className="text-2xl font-semibold text-gray-900">Banking</h1>
          <p className="text-sm text-gray-500 mt-1">
            Your accounts, the bank&rsquo;s version of them, and the cheques in
            between.
          </p>
        </div>

        {error && (
          <div className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
            {error}
          </div>
        )}

        <div className="flex gap-1 mb-6 border-b border-gray-200">
          {TABS.map((t) => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px ${
                tab === t.id
                  ? 'border-gray-900 text-gray-900'
                  : 'border-transparent text-gray-500 hover:text-gray-700'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {tab === 'accounts' && (
          <AccountsTab accounts={accounts} onChanged={loadAccounts} />
        )}
        {tab === 'reconcile' && <ReconcileTab accounts={accounts ?? []} />}
        {tab === 'cheques' && <ChequesTab accounts={accounts ?? []} />}
      </div>
    </SidebarLayout>
  );
}

/* ------------------------------------------------------------------ */
/* Accounts                                                            */
/* ------------------------------------------------------------------ */

function AccountsTab({
  accounts,
  onChanged,
}: {
  accounts: BankAccount[] | null;
  onChanged: () => void;
}) {
  const [showForm, setShowForm] = useState(false);

  if (!accounts) return <p className="text-sm text-gray-500">Loading…</p>;

  const total = accounts
    .filter((a) => a.isActive)
    .reduce((t, a) => t + num(a.balance), 0);

  return (
    <div>
      <div className="flex items-center justify-between mb-4">
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 flex-1 mr-4">
          <Figure label="Accounts" value={String(accounts.length)} />
          <Figure label="Total on the books" value={formatAmount(total)} />
        </div>
        <button
          onClick={() => setShowForm((s) => !s)}
          className="px-4 py-2 rounded-lg bg-gray-900 text-white text-sm font-medium hover:bg-gray-800 shrink-0"
        >
          {showForm ? 'Close' : 'Add an account'}
        </button>
      </div>

      {showForm && (
        <AccountForm
          onSaved={() => {
            setShowForm(false);
            onChanged();
          }}
        />
      )}

      {accounts.length === 0 ? (
        <Empty>
          No bank accounts yet. Add one and every payment through it will post
          to its own ledger, so the Balance Sheet shows one line per account
          instead of a single lump called &ldquo;Bank&rdquo;.
        </Empty>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
          <table className="min-w-full text-sm">
            <thead className="bg-gray-50 text-gray-600">
              <tr>
                <Th>Account</Th>
                <Th>Bank</Th>
                <Th>Number</Th>
                <Th>Type</Th>
                <Th>Ledger</Th>
                <Th right>Balance</Th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {accounts.map((a) => (
                <tr key={a.id} className={a.isActive ? '' : 'opacity-50'}>
                  <Td>
                    <span className="font-medium text-gray-900">{a.name}</span>
                    {a.isDefault && (
                      <span className="ml-2 text-[11px] px-1.5 py-0.5 rounded bg-gray-100 text-gray-600">
                        default
                      </span>
                    )}
                    {!a.isActive && (
                      <span className="ml-2 text-[11px] px-1.5 py-0.5 rounded bg-gray-100 text-gray-500">
                        switched off
                      </span>
                    )}
                  </Td>
                  <Td>{a.bankName || '—'}</Td>
                  <Td mono>{a.accountNumber || '—'}</Td>
                  <Td>
                    {ACCOUNT_TYPES.find((t) => t.id === a.accountType)?.label ??
                      a.accountType}
                  </Td>
                  <Td mono>{a.ledger.code}</Td>
                  <Td right mono>
                    {formatAmount(num(a.balance))}
                  </Td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Note>
        A balance here is read from the journal, the same way the Trial Balance
        reads it, so the two can never disagree. An overdraft or cash-credit
        account running negative is normal, not an error.
      </Note>
    </div>
  );
}

function AccountForm({ onSaved }: { onSaved: () => void }) {
  const [form, setForm] = useState({
    name: '',
    bankName: '',
    accountNumber: '',
    ifsc: '',
    accountType: 'CURRENT',
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));

  const submit = async () => {
    setSaving(true);
    setError(null);
    try {
      await api.post('/banking/accounts', form);
      onSaved();
    } catch (e: any) {
      setError(e?.message || 'Could not save the account.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mb-6 rounded-lg border border-gray-200 bg-white p-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
        <Field label="What you call it">
          <Input
            value={form.name}
            onChange={(v) => set('name', v)}
            placeholder="HDFC Current"
          />
        </Field>
        <Field label="Bank">
          <Input value={form.bankName} onChange={(v) => set('bankName', v)} />
        </Field>
        <Field label="Account number">
          <Input
            value={form.accountNumber}
            onChange={(v) => set('accountNumber', v)}
          />
        </Field>
        <Field label="IFSC">
          <Input value={form.ifsc} onChange={(v) => set('ifsc', v)} />
        </Field>
        <Field label="Type">
          <Select
            value={form.accountType}
            onChange={(v) => set('accountType', v)}
            options={ACCOUNT_TYPES}
          />
        </Field>
      </div>

      <p className="text-xs text-gray-500 mt-3">
        An opening balance is not set here. It goes through Accounting &rsaquo;
        Opening Balances with its matching entry, so the books stay balanced
        from the first day.
      </p>

      {error && <p className="text-sm text-red-700 mt-3">{error}</p>}

      <button
        onClick={submit}
        disabled={saving || !form.name.trim()}
        className="mt-4 px-4 py-2 rounded-lg bg-gray-900 text-white text-sm font-medium disabled:opacity-40"
      >
        {saving ? 'Saving…' : 'Add account'}
      </button>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Reconciliation                                                      */
/* ------------------------------------------------------------------ */

function ReconcileTab({ accounts }: { accounts: BankAccount[] }) {
  const [accountId, setAccountId] = useState('');
  const [summary, setSummary] = useState<Summary | null>(null);
  const [lines, setLines] = useState<StatementLine[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!accountId && accounts.length) setAccountId(accounts[0].id);
  }, [accounts, accountId]);

  const load = useCallback(async () => {
    if (!accountId) return;
    setBusy(true);
    setError(null);
    try {
      const [s, l] = await Promise.all([
        api.get(`/banking/accounts/${accountId}/reconciliation`),
        api.get(`/banking/accounts/${accountId}/statement`),
      ]);
      setSummary(s);
      setLines(Array.isArray(l) ? l : (l?.lines ?? []));
    } catch (e: any) {
      setError(e?.message || 'Could not load the reconciliation.');
    } finally {
      setBusy(false);
    }
  }, [accountId]);

  useEffect(() => {
    load();
  }, [load]);

  if (accounts.length === 0) {
    return <Empty>Add a bank account first — there is nothing to reconcile against.</Empty>;
  }

  return (
    <div>
      <div className="flex flex-wrap items-end gap-3 mb-4">
        <Field label="Account">
          <Select
            value={accountId}
            onChange={setAccountId}
            options={accounts.map((a) => ({ id: a.id, label: a.name }))}
          />
        </Field>
        <ImportButton
          accountId={accountId}
          onImported={(msg) => {
            setNotice(msg);
            load();
          }}
          onError={setError}
        />
      </div>

      {notice && (
        <div className="mb-4 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900">
          {notice}
        </div>
      )}
      {error && (
        <div className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          {error}
        </div>
      )}

      {busy && <p className="text-sm text-gray-500">Loading…</p>}

      {summary && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-2">
            <Figure
              label="Your books say"
              value={formatAmount(summary.bookBalance)}
            />
            <Figure
              label="The bank says"
              value={
                summary.statementBalance === null
                  ? '—'
                  : formatAmount(summary.statementBalance)
              }
              hint={
                summary.statementBalanceAsAt
                  ? `as at ${formatDate(summary.statementBalanceAsAt)}`
                  : undefined
              }
            />
            <Figure
              label="Difference"
              value={
                summary.difference === null
                  ? '—'
                  : formatAmount(summary.difference)
              }
              tone={
                summary.difference === null || summary.difference === 0
                  ? 'good'
                  : undefined
              }
            />
            <Figure
              label="Not yet matched"
              value={`${summary.unmatched.count} line${
                summary.unmatched.count === 1 ? '' : 's'
              }`}
              hint={formatAmount(summary.unmatched.amount)}
            />
          </div>

          {/*
            The explanation sits directly under the difference, because a
            difference without one is what sends somebody hunting for an
            afternoon.
          */}
          {!summary.comparable ? (
            <Note tone="warn">{summary.whyNotComparable}</Note>
          ) : summary.difference === 0 ? (
            <Note tone="good">
              The books and the bank agree exactly.
            </Note>
          ) : (
            <Note>
              The difference is {formatAmount(Math.abs(summary.difference ?? 0))}
              , and {summary.unmatched.count === 0
                ? 'no statement line is left unmatched, so it is explained by entries the bank has not seen yet — most often a cheque issued but not presented.'
                : `${summary.unmatched.count} statement line${
                    summary.unmatched.count === 1 ? '' : 's'
                  } totalling ${formatAmount(
                    summary.unmatched.amount,
                  )} are not matched to anything. Start there.`}
            </Note>
          )}
        </>
      )}

      {lines && lines.length > 0 && (
        <div className="mt-6 overflow-x-auto rounded-lg border border-gray-200 bg-white">
          <table className="min-w-full text-sm">
            <thead className="bg-gray-50 text-gray-600">
              <tr>
                <Th>Date</Th>
                <Th>Description</Th>
                <Th>Reference</Th>
                <Th right>Amount</Th>
                <Th>Status</Th>
                <Th />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {lines.map((l) => (
                <LineRow key={l.id} line={l} onChanged={load} />
              ))}
            </tbody>
          </table>
        </div>
      )}

      {lines && lines.length === 0 && (
        <Empty>
          No statement imported for this account yet. Importing a statement
          records what the bank says; it posts nothing to your ledger.
        </Empty>
      )}
    </div>
  );
}

function LineRow({
  line,
  onChanged,
}: {
  line: StatementLine;
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [suggestions, setSuggestions] = useState<any[] | null>(null);
  const [busy, setBusy] = useState(false);

  const openSuggestions = async () => {
    setOpen((o) => !o);
    if (suggestions) return;
    try {
      setSuggestions(
        await api.get(`/banking/statement-lines/${line.id}/suggestions`),
      );
    } catch {
      setSuggestions([]);
    }
  };

  const act = async (path: string, body?: any) => {
    setBusy(true);
    try {
      await api.post(`/banking/statement-lines/${line.id}/${path}`, body ?? {});
      onChanged();
    } finally {
      setBusy(false);
    }
  };

  const tone =
    line.status === 'MATCHED'
      ? 'bg-emerald-50 text-emerald-700'
      : line.status === 'IGNORED'
        ? 'bg-gray-100 text-gray-500'
        : 'bg-amber-50 text-amber-700';

  return (
    <>
      <tr>
        <Td>{formatDate(line.date)}</Td>
        <Td>{line.description}</Td>
        <Td mono>{line.reference || '—'}</Td>
        <Td right mono>
          <span className={num(line.amount) < 0 ? 'text-red-700' : ''}>
            {formatAmount(num(line.amount))}
          </span>
        </Td>
        <Td>
          <span className={`text-[11px] px-2 py-0.5 rounded ${tone}`}>
            {line.status.toLowerCase()}
          </span>
        </Td>
        <Td right>
          {line.status === 'UNMATCHED' && (
            <div className="flex gap-2 justify-end">
              <SmallButton onClick={openSuggestions} disabled={busy}>
                {open ? 'Close' : 'Find the entry'}
              </SmallButton>
              <SmallButton onClick={() => act('ignore')} disabled={busy}>
                Ignore
              </SmallButton>
            </div>
          )}
          {line.status !== 'UNMATCHED' && (
            <SmallButton onClick={() => act('unmatch')} disabled={busy}>
              Undo
            </SmallButton>
          )}
        </Td>
      </tr>

      {open && (
        <tr>
          <td colSpan={6} className="bg-gray-50 px-4 py-3">
            {/*
              Said plainly, because it is the thing users most often get
              wrong about this screen.
            */}
            <p className="text-xs text-gray-500 mb-2">
              Matching says &ldquo;this bank line is that entry&rdquo;. It
              writes nothing to your ledger — the entry already exists.
            </p>
            {suggestions === null && (
              <p className="text-sm text-gray-500">Looking…</p>
            )}
            {suggestions?.length === 0 && (
              <p className="text-sm text-gray-600">
                Nothing in the books looks like this line. It may be a
                transaction you have not entered yet.
              </p>
            )}
            {suggestions?.map((s: any) => (
              <div
                key={s.entryId}
                className="flex items-center justify-between py-1.5 border-b border-gray-200 last:border-0"
              >
                <div className="text-sm">
                  <span className="font-medium text-gray-900">
                    {s.voucherNumber ?? '—'}
                  </span>
                  <span className="text-gray-500 ml-2">{s.voucherType}</span>
                  <span className="text-gray-500 ml-2">
                    {formatAmount(num(s.amount))}
                  </span>
                  {/* `why` is a list of reasons; joined, or React runs them
                      together into "same amountsame date". */}
                  {s.why?.length > 0 && (
                    <span className="text-gray-400 ml-2 text-xs">
                      {s.why.join(', ')}
                    </span>
                  )}
                </div>
                <SmallButton
                  onClick={() =>
                    act('match', { entryId: s.entryId })
                  }
                  disabled={busy}
                >
                  This one
                </SmallButton>
              </div>
            ))}
          </td>
        </tr>
      )}
    </>
  );
}

function ImportButton({
  accountId,
  onImported,
  onError,
}: {
  accountId: string;
  onImported: (msg: string) => void;
  onError: (msg: string) => void;
}) {
  const [busy, setBusy] = useState(false);

  const pick = async (file: File) => {
    setBusy(true);
    try {
      const csv = await file.text();
      const r: any = await api.post(
        `/banking/accounts/${accountId}/statement`,
        { csv },
      );
      const bits = [`Read ${r.read}, imported ${r.imported}`];
      if (r.alreadyHeld)
        bits.push(`${r.alreadyHeld} already imported, so left alone`);
      if (r.unreadable?.length)
        bits.push(`${r.unreadable.length} row(s) could not be read`);
      onImported(`${bits.join('. ')}. Nothing was posted to your ledger.`);
    } catch (e: any) {
      onError(e?.message || 'Could not import that statement.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <label className="px-3 py-2 rounded-lg border border-gray-300 text-sm cursor-pointer hover:bg-gray-50">
      {busy ? 'Importing…' : 'Import statement (CSV)'}
      <input
        type="file"
        accept=".csv,text/csv"
        className="hidden"
        disabled={!accountId || busy}
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) pick(f);
          e.target.value = '';
        }}
      />
    </label>
  );
}

/* ------------------------------------------------------------------ */
/* Cheques                                                             */
/* ------------------------------------------------------------------ */

function ChequesTab({ accounts }: { accounts: BankAccount[] }) {
  const [rows, setRows] = useState<Cheque[] | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setRows(await api.get('/banking/cheques'));
    } catch (e: any) {
      setError(e?.message || 'Could not load cheques.');
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const groups = useMemo(() => {
    const list = rows ?? [];
    return {
      dueNow: list.filter((c) => c.dueNow),
      pdc: list.filter((c) => c.status === 'PDC' && !c.dueNow),
      open: list.filter(
        (c) => c.status === 'PENDING' || c.status === 'DEPOSITED',
      ),
      done: list.filter((c) =>
        ['CLEARED', 'BOUNCED', 'CANCELLED'].includes(c.status),
      ),
    };
  }, [rows]);

  return (
    <div>
      <div className="flex items-center justify-between mb-4">
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 flex-1 mr-4">
          <Figure
            label="Due to be banked"
            value={String(groups.dueNow.length)}
            hint={
              groups.dueNow.length
                ? formatAmount(
                    groups.dueNow.reduce((t, c) => t + num(c.amount), 0),
                  )
                : undefined
            }
            tone={groups.dueNow.length ? 'warn' : undefined}
          />
          <Figure
            label="Post-dated, held"
            value={String(groups.pdc.length)}
            hint={
              groups.pdc.length
                ? formatAmount(groups.pdc.reduce((t, c) => t + num(c.amount), 0))
                : undefined
            }
          />
          <Figure
            label="In hand / deposited"
            value={String(groups.open.length)}
          />
        </div>
        <button
          onClick={() => setShowForm((s) => !s)}
          className="px-4 py-2 rounded-lg bg-gray-900 text-white text-sm font-medium hover:bg-gray-800 shrink-0"
        >
          {showForm ? 'Close' : 'Record a cheque'}
        </button>
      </div>

      {error && (
        <div className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          {error}
        </div>
      )}

      {showForm && (
        <ChequeForm
          accounts={accounts}
          onSaved={() => {
            setShowForm(false);
            load();
          }}
        />
      )}

      {groups.dueNow.length > 0 && (
        <Note tone="warn">
          {groups.dueNow.length} post-dated cheque
          {groups.dueNow.length === 1 ? ' has' : 's have'} reached their date
          and can be banked. Until you present them they are not in your books
          and not in your bank.
        </Note>
      )}

      {rows === null && <p className="text-sm text-gray-500">Loading…</p>}

      {rows && rows.length === 0 && (
        <Empty>
          No cheques recorded. A post-dated cheque recorded here posts nothing
          until its date arrives — which is the point of recording it.
        </Empty>
      )}

      {rows && rows.length > 0 && (
        <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
          <table className="min-w-full text-sm">
            <thead className="bg-gray-50 text-gray-600">
              <tr>
                <Th>Number</Th>
                <Th>Dated</Th>
                <Th>Party</Th>
                <Th>Direction</Th>
                <Th right>Amount</Th>
                <Th>Status</Th>
                <Th />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {[...groups.dueNow, ...groups.open, ...groups.pdc, ...groups.done].map(
                (c) => (
                  <ChequeRow key={c.id} cheque={c} onChanged={load} />
                ),
              )}
            </tbody>
          </table>
        </div>
      )}

      <Note>
        A cheque you receive sits in Cheques-in-Hand, not in a bank, until the
        bank credits it. A cheque you write leaves your account the day you
        write it — which is why an unpresented cheque shows up as a
        reconciliation difference, correctly.
      </Note>
    </div>
  );
}

function ChequeRow({
  cheque,
  onChanged,
}: {
  cheque: Cheque;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const act = async (path: string, body?: any) => {
    setBusy(true);
    setError(null);
    try {
      await api.post(`/banking/cheques/${cheque.id}/${path}`, body ?? {});
      onChanged();
    } catch (e: any) {
      setError(e?.message || 'That did not work.');
    } finally {
      setBusy(false);
    }
  };

  const tone =
    cheque.status === 'CLEARED'
      ? 'bg-emerald-50 text-emerald-700'
      : cheque.status === 'BOUNCED'
        ? 'bg-red-50 text-red-700'
        : cheque.status === 'PDC'
          ? 'bg-blue-50 text-blue-700'
          : cheque.status === 'CANCELLED'
            ? 'bg-gray-100 text-gray-500'
            : 'bg-amber-50 text-amber-700';

  const inward = cheque.direction === 'INWARD';

  return (
    <tr className={cheque.dueNow ? 'bg-amber-50/40' : ''}>
      <Td mono>{cheque.chequeNumber}</Td>
      <Td>
        {formatDate(cheque.instrumentDate)}
        {cheque.dueNow && (
          <span className="ml-2 text-[11px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800">
            due now
          </span>
        )}
      </Td>
      <Td>{cheque.customer?.name ?? cheque.vendor?.name ?? '—'}</Td>
      <Td>{inward ? 'Received' : 'Issued'}</Td>
      <Td right mono>
        {formatAmount(num(cheque.amount))}
      </Td>
      <Td>
        <span className={`text-[11px] px-2 py-0.5 rounded ${tone}`}>
          {cheque.status === 'PDC' ? 'post-dated' : cheque.status.toLowerCase()}
        </span>
        {cheque.status === 'PDC' && (
          <span className="block text-[11px] text-gray-500 mt-0.5">
            not in the books yet
          </span>
        )}
        {cheque.bounceReason && (
          <span className="block text-[11px] text-red-600 mt-0.5">
            {cheque.bounceReason}
          </span>
        )}
        {error && (
          <span className="block text-[11px] text-red-600 mt-0.5">{error}</span>
        )}
      </Td>
      <Td right>
        <div className="flex gap-2 justify-end">
          {cheque.status === 'PDC' && (
            <>
              <SmallButton
                onClick={() => act('present')}
                disabled={busy || cheque.isPostDated}
                title={
                  cheque.isPostDated
                    ? 'Not until the date on the cheque'
                    : undefined
                }
              >
                Present
              </SmallButton>
              <SmallButton onClick={() => act('cancel')} disabled={busy}>
                Cancel
              </SmallButton>
            </>
          )}
          {inward && cheque.status === 'PENDING' && (
            <SmallButton onClick={() => act('deposit')} disabled={busy}>
              Deposit
            </SmallButton>
          )}
          {inward &&
            (cheque.status === 'PENDING' || cheque.status === 'DEPOSITED') && (
              <>
                <SmallButton onClick={() => act('clear')} disabled={busy}>
                  Cleared
                </SmallButton>
                <SmallButton
                  onClick={() => {
                    const reason = window.prompt(
                      'Why did it bounce? (as the bank put it)',
                    );
                    if (reason !== null) act('bounce', { reason });
                  }}
                  disabled={busy}
                >
                  Bounced
                </SmallButton>
              </>
            )}
        </div>
      </Td>
    </tr>
  );
}

function ChequeForm({
  accounts,
  onSaved,
}: {
  accounts: BankAccount[];
  onSaved: () => void;
}) {
  const today = new Date().toISOString().slice(0, 10);
  const [direction, setDirection] = useState('INWARD');
  const [form, setForm] = useState({
    chequeNumber: '',
    instrumentDate: today,
    amount: '',
    drawnOnBank: '',
    customerId: '',
    vendorId: '',
    bankAccountId: '',
    notes: '',
  });
  const [parties, setParties] = useState<{ id: string; label: string }[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));

  useEffect(() => {
    const path = direction === 'INWARD' ? '/customers' : '/purchases/vendors';
    api
      .get(path)
      .then((d: any) => {
        const list = Array.isArray(d) ? d : (d?.customers ?? d?.vendors ?? []);
        setParties(list.map((p: any) => ({ id: p.id, label: p.name })));
      })
      .catch(() => setParties([]));
  }, [direction]);

  const postDated = form.instrumentDate > today;

  const submit = async () => {
    setSaving(true);
    setError(null);
    try {
      await api.post('/banking/cheques', {
        direction,
        chequeNumber: form.chequeNumber.trim(),
        instrumentDate: new Date(form.instrumentDate).toISOString(),
        amount: Number(form.amount),
        drawnOnBank: form.drawnOnBank || undefined,
        bankAccountId: form.bankAccountId || undefined,
        customerId: direction === 'INWARD' ? form.customerId : undefined,
        vendorId: direction === 'OUTWARD' ? form.vendorId : undefined,
        notes: form.notes || undefined,
      });
      onSaved();
    } catch (e: any) {
      setError(e?.message || 'Could not save the cheque.');
    } finally {
      setSaving(false);
    }
  };

  const partyId = direction === 'INWARD' ? form.customerId : form.vendorId;

  return (
    <div className="mb-6 rounded-lg border border-gray-200 bg-white p-4">
      <div className="flex gap-2 mb-4">
        {[
          { id: 'INWARD', label: 'Received from a customer' },
          { id: 'OUTWARD', label: 'Issued to a supplier' },
        ].map((d) => (
          <button
            key={d.id}
            onClick={() => setDirection(d.id)}
            className={`px-3 py-1.5 rounded-lg text-sm border ${
              direction === d.id
                ? 'border-gray-900 bg-gray-900 text-white'
                : 'border-gray-300 text-gray-700'
            }`}
          >
            {d.label}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
        <Field label="Cheque number">
          <Input
            value={form.chequeNumber}
            onChange={(v) => set('chequeNumber', v)}
          />
        </Field>
        <Field label="Date on the cheque">
          <input
            type="date"
            value={form.instrumentDate}
            onChange={(e) => set('instrumentDate', e.target.value)}
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
          />
        </Field>
        <Field label="Amount">
          <Input
            value={form.amount}
            onChange={(v) => set('amount', v)}
            type="number"
          />
        </Field>
        <Field label={direction === 'INWARD' ? 'Customer' : 'Supplier'}>
          <Select
            value={partyId}
            onChange={(v) =>
              set(direction === 'INWARD' ? 'customerId' : 'vendorId', v)
            }
            options={[{ id: '', label: 'Choose…' }, ...parties]}
          />
        </Field>
        {direction === 'INWARD' ? (
          <Field label="Drawn on (their bank)">
            <Input
              value={form.drawnOnBank}
              onChange={(v) => set('drawnOnBank', v)}
            />
          </Field>
        ) : (
          <Field label="Paid from">
            <Select
              value={form.bankAccountId}
              onChange={(v) => set('bankAccountId', v)}
              options={[
                { id: '', label: 'Default account' },
                ...accounts.map((a) => ({ id: a.id, label: a.name })),
              ]}
            />
          </Field>
        )}
      </div>

      {/*
        The consequence of the date, stated before saving rather than
        discovered afterwards — the same rule the expenses page follows for
        the input-credit question.
      */}
      <div
        className={`mt-4 rounded-lg px-4 py-3 text-sm ${
          postDated
            ? 'bg-blue-50 text-blue-900 border border-blue-200'
            : 'bg-gray-50 text-gray-700 border border-gray-200'
        }`}
      >
        {postDated ? (
          <>
            <strong>Post-dated.</strong> This will be held until{' '}
            {formatDate(form.instrumentDate)} and will post nothing to your
            books until you present it. It is not money yet.
          </>
        ) : direction === 'INWARD' ? (
          <>
            <strong>Posts now.</strong> The customer&rsquo;s balance goes down
            and the amount sits in Cheques-in-Hand — not in a bank account —
            until you mark it cleared.
          </>
        ) : (
          <>
            <strong>Posts now.</strong> The amount leaves the account today,
            which is the convention. Until the payee banks it, it will show as
            a reconciliation difference.
          </>
        )}
      </div>

      {error && <p className="text-sm text-red-700 mt-3">{error}</p>}

      <button
        onClick={submit}
        disabled={
          saving ||
          !form.chequeNumber.trim() ||
          !Number(form.amount) ||
          !partyId
        }
        className="mt-4 px-4 py-2 rounded-lg bg-gray-900 text-white text-sm font-medium disabled:opacity-40"
      >
        {saving ? 'Saving…' : postDated ? 'Hold this cheque' : 'Record cheque'}
      </button>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Small shared pieces                                                 */
/* ------------------------------------------------------------------ */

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

function Input({
  value,
  onChange,
  placeholder,
  type,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  type?: string;
}) {
  return (
    <input
      type={type ?? 'text'}
      value={value}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
      className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
    />
  );
}

function Select({
  value,
  onChange,
  options,
}: {
  value: string;
  onChange: (v: string) => void;
  options: { id: string; label: string }[];
}) {
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white"
    >
      {options.map((o) => (
        <option key={o.id} value={o.id}>
          {o.label}
        </option>
      ))}
    </select>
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

function Note({
  children,
  tone,
}: {
  children: React.ReactNode;
  tone?: 'good' | 'warn';
}) {
  const cls =
    tone === 'good'
      ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
      : tone === 'warn'
        ? 'border-amber-200 bg-amber-50 text-amber-900'
        : 'border-gray-200 bg-gray-50 text-gray-600';
  return (
    <div className={`mt-4 rounded-lg border px-4 py-3 text-sm ${cls}`}>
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

function SmallButton({
  children,
  onClick,
  disabled,
  title,
}: {
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title={title}
      className="px-2.5 py-1 rounded border border-gray-300 text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-40"
    >
      {children}
    </button>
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
      className={`px-3 py-2 text-gray-700 ${right ? 'text-right' : ''} ${
        mono ? 'font-mono text-xs' : ''
      }`}
    >
      {children}
    </td>
  );
}
