'use client';

/**
 * Switching between the businesses one login can act for (roadmap Phase 4).
 *
 * THE DESIGN RULE HERE: it must be impossible to look at one business's
 * figures while believing you are in another.
 *
 * That is the whole risk of this feature, and it is worse than an error
 * message, because nothing looks broken. The same defect bit the API in four
 * places at once — the token was issued for the right business while the
 * payload named the wrong one — and the screen can reproduce it on its own in
 * two ways:
 *
 * 1. Stale data. Every page holds its rows in React state, and a switch that
 *    only swapped the token would leave the Invoices page showing the previous
 *    business's bills under the new business's name. So a switch reloads the
 *    application rather than re-rendering it. A reload is a blunt instrument
 *    and it is the right one: it is the only way to be certain that no
 *    component, store or in-flight request is still holding the old business,
 *    and it happens once, deliberately, at a moment the user chose.
 *
 * 2. A half-applied switch. The token is written first and the reload follows
 *    immediately, so there is no window in which the app is rendering business
 *    A with business B's token in localStorage.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { Building2, Check, ChevronsUpDown, Plus, X } from 'lucide-react';
import { api } from '../lib/api';
import { useAuthStore } from '../store/authStore';

interface Business {
  membershipId: string;
  tenantId: string;
  name: string;
  slug: string;
  gstin?: string | null;
  stateCode?: string | null;
  businessType?: string | null;
  role: string;
  isDefault: boolean;
}

export default function BusinessSwitcher({ compact }: { compact?: boolean }) {
  const { user, setAuth } = useAuthStore();
  const [businesses, setBusinesses] = useState<Business[] | null>(null);
  const [open, setOpen] = useState(false);
  const [switching, setSwitching] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setBusinesses(await api.get('/auth/businesses'));
    } catch {
      // A login that cannot list its businesses still has the one it is in.
      // Failing quietly here is right: this is a convenience in the sidebar,
      // not something a billing screen should be blocked on.
      setBusinesses([]);
    }
  }, []);

  useEffect(() => {
    if (user?.tenantId) load();
  }, [user?.tenantId, load]);

  // The platform owner has no business of their own and reads tenant data
  // through /admin, so there is nothing here for them.
  if (!user?.tenantId) return null;

  const current =
    businesses?.find((b) => b.tenantId === user.tenantId) ?? null;
  const others = (businesses ?? []).filter((b) => b.tenantId !== user.tenantId);
  const canAdd = user.role === 'ADMIN';

  // One business and no way to add another: a dropdown that only ever says the
  // same single thing is noise in a sidebar that already shows the name.
  if ((businesses?.length ?? 0) <= 1 && !canAdd) return null;

  const switchTo = async (b: Business) => {
    setError(null);
    setSwitching(b.tenantId);
    try {
      const res: any = await api.post(`/auth/businesses/${b.tenantId}/switch`, {});
      setAuth(res.user, res.tokens.accessToken, res.tokens.refreshToken);
      // See the note at the top: a reload, not a re-render, because every page
      // in this app holds the previous business's rows in React state.
      window.location.href = '/dashboard';
    } catch (e: any) {
      setError(e?.message || 'Could not switch business.');
      setSwitching(null);
    }
  };

  const addBusiness = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!newName.trim()) return setError('Give the business a name.');
    setSaving(true);
    try {
      await api.post('/auth/businesses', { businessName: newName.trim() });
      setNewName('');
      setAdding(false);
      await load();
    } catch (e: any) {
      setError(e?.message || 'Could not add that business.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="relative">
      <button
        onClick={() => {
          setOpen((o) => !o);
          setAdding(false);
          setError(null);
        }}
        className={`flex w-full items-center gap-2 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/40 px-2.5 ${
          compact ? 'py-1.5' : 'py-2'
        } text-left hover:bg-zinc-50 dark:hover:bg-zinc-800/40 transition-colors`}
      >
        <Building2 className="h-4 w-4 shrink-0 text-zinc-500" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-xs font-semibold text-zinc-900 dark:text-zinc-100">
            {current?.name ?? user.tenant?.name ?? 'Business'}
          </span>
          {!compact && (
            <span className="block text-[10px] uppercase tracking-wider text-zinc-500">
              {others.length > 0
                ? `${others.length + 1} businesses`
                : 'Switch or add'}
            </span>
          )}
        </span>
        <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
      </button>

      {open && (
        <div className="absolute bottom-full left-0 z-50 mb-2 w-full min-w-[15rem] overflow-hidden rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 shadow-lg">
          <div className="flex items-center justify-between border-b border-zinc-100 dark:border-zinc-800 px-3 py-2">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
              Your businesses
            </span>
            <button
              onClick={() => setOpen(false)}
              className="text-zinc-400 hover:text-zinc-600"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <ul className="max-h-64 overflow-y-auto py-1">
            {(businesses ?? []).map((b) => {
              const isCurrent = b.tenantId === user.tenantId;
              return (
                <li key={b.tenantId}>
                  <button
                    disabled={isCurrent || switching !== null}
                    onClick={() => switchTo(b)}
                    className={`flex w-full items-start gap-2 px-3 py-2 text-left text-sm transition-colors ${
                      isCurrent
                        ? 'bg-emerald-50 dark:bg-emerald-500/10 cursor-default'
                        : 'hover:bg-zinc-50 dark:hover:bg-zinc-800/50 disabled:opacity-50'
                    }`}
                  >
                    <span className="mt-0.5 w-4 shrink-0">
                      {isCurrent && (
                        <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                      )}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium text-zinc-900 dark:text-zinc-100">
                        {b.name}
                      </span>
                      <span className="block truncate text-[10px] text-zinc-500">
                        {/* The role is shown because it is not always the same:
                            a person can own one firm and only help with
                            another, and which one they are in changes what
                            they are allowed to do. */}
                        {b.role === 'ADMIN' ? 'Owner' : 'Team member'}
                        {b.gstin ? ` · ${b.gstin}` : ''}
                        {b.isDefault ? ' · opens at sign-in' : ''}
                      </span>
                    </span>
                    {switching === b.tenantId && (
                      <span className="text-[10px] text-zinc-500">Switching…</span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>

          {canAdd && !adding && (
            <button
              onClick={() => setAdding(true)}
              className="flex w-full items-center gap-2 border-t border-zinc-100 dark:border-zinc-800 px-3 py-2 text-sm text-zinc-700 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800/50"
            >
              <Plus className="h-3.5 w-3.5" />
              Add another business
            </button>
          )}

          {canAdd && adding && (
            <form
              onSubmit={addBusiness}
              className="border-t border-zinc-100 dark:border-zinc-800 p-3"
            >
              <input
                autoFocus
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="Second firm's name"
                className="w-full rounded-lg border border-zinc-300 dark:border-zinc-700 bg-transparent px-2.5 py-1.5 text-sm"
              />
              <p className="mt-1.5 text-[10px] leading-relaxed text-zinc-500">
                Starts empty, with its own invoice numbering, GSTIN and books.
                Your session stays where it is — switch to it when you are ready
                to bill from it.
              </p>
              <div className="mt-2 flex gap-2">
                <button
                  type="submit"
                  disabled={saving}
                  className="flex-1 rounded-lg bg-zinc-900 dark:bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
                >
                  {saving ? 'Creating…' : 'Create'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAdding(false);
                    setNewName('');
                  }}
                  className="rounded-lg border border-zinc-300 dark:border-zinc-700 px-3 py-1.5 text-xs"
                >
                  Cancel
                </button>
              </div>
            </form>
          )}

          {error && (
            <p className="border-t border-red-100 dark:border-red-900/40 bg-red-50 dark:bg-red-950/20 px-3 py-2 text-[11px] text-red-700 dark:text-red-300">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
