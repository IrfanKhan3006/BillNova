'use client';

/**
 * Error boundary for the accounting screens.
 *
 * Without one, a render error anywhere under /accounting takes down the whole
 * app shell and the user gets Next's bare "This page couldn't load" with no
 * sidebar and no way back. That is what happened on 8 Dec 2026: switching tab
 * handed a panel the previous tab's response, the shapes differ, and reading
 * an absent array threw. The shape bug is fixed at the source, but a statement
 * screen should never be one unexpected payload away from a white page.
 *
 * `unstable_retry` is the Next 16.2 prop. `reset` only clears the error state
 * without re-fetching, which here would re-render the same bad data straight
 * back into the same error.
 */

import { useEffect } from 'react';
import Link from 'next/link';
import { AlertTriangle, RefreshCw } from 'lucide-react';

export default function AccountingError({
  error,
  unstable_retry,
}: {
  error: Error & { digest?: string };
  unstable_retry: () => void;
}) {
  useEffect(() => {
    // No error service wired up yet, so the console is the only trail there is.
    console.error('[accounting]', error);
  }, [error]);

  return (
    <div className="flex min-h-[60vh] items-center justify-center p-6">
      <div className="max-w-md rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-8 text-center">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-amber-100 dark:bg-amber-950/40 text-amber-600 dark:text-amber-500">
          <AlertTriangle className="h-5 w-5" />
        </div>
        <h2 className="mt-4 text-lg font-bold tracking-tight">
          This statement could not be shown
        </h2>
        <p className="mt-2 text-sm text-zinc-500 leading-relaxed">
          Nothing in your books has changed — this is a display problem, not an
          accounting one. Your ledger entries are untouched.
        </p>
        {error?.digest && (
          <p className="mt-2 font-mono text-[10px] text-zinc-400">
            ref {error.digest}
          </p>
        )}
        <div className="mt-5 flex items-center justify-center gap-3">
          <button
            onClick={() => unstable_retry()}
            className="flex items-center gap-2 rounded-xl bg-purple-500 px-4 py-2 text-xs font-extrabold text-white hover:bg-purple-400 transition"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Try again
          </button>
          <Link
            href="/dashboard"
            className="rounded-xl border border-zinc-200 dark:border-zinc-700 px-4 py-2 text-xs font-semibold hover:bg-zinc-50 dark:hover:bg-zinc-800 transition"
          >
            Back to dashboard
          </Link>
        </div>
      </div>
    </div>
  );
}
