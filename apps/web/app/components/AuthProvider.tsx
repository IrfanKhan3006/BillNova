'use client';

import React, { useEffect } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { useAuthStore } from '../store/authStore';
import { api } from '../lib/api';

// What a team (sub) user may open. Everything else sends them to the dashboard.
const USER_PATHS = [
  '/dashboard',
  '/billing',
  '/invoices',
  '/purchases',
  '/quotations',
  '/sales-orders',
  '/purchase-orders',
  '/challans',
  '/credit-notes',
  '/debit-notes',
  '/appointments',
  '/advance-bills',
  '/customers',
  '/products',
  '/payments',
];

export default function AuthProvider({ children }: { children: React.ReactNode }) {
  const { hydrate, isAuthenticated, isLoading } = useAuthStore();
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    hydrate();
  }, [hydrate]);

  useEffect(() => {
    if (isAuthenticated) {
      api.get('/auth/me')
        .then((res) => {
          // Update zustand state and localStorage to capture live feature gates
          useAuthStore.setState({ user: res });
          localStorage.setItem('user', JSON.stringify(res));
        })
        .catch((err) => {
          console.error('Failed to sync live session settings:', err);
        });
    }
  }, [isAuthenticated]);

  const user = useAuthStore((state) => state.user);

  useEffect(() => {
    const stored = typeof window !== 'undefined' ? localStorage.getItem('billnova_theme') : null;
    const theme = stored || user?.tenant?.theme || 'LIGHT';
    const root = document.documentElement;
    if (theme === 'LIGHT') {
      root.classList.remove('dark');
      root.classList.add('light');
    } else {
      root.classList.remove('light');
      root.classList.add('dark');
    }
  }, [user?.tenant?.theme]);

  useEffect(() => {
    if (isLoading) return;

    // Contact page and public bill links are open to everyone (logged in or
    // not) — never redirect.
    // Public, login-free pages: shared bill, shared order-document links and
    // the Super Admin's one-time set-password link.
    if (
      pathname === '/contact' ||
      pathname === '/bill' ||
      pathname === '/doc' ||
      pathname === '/set-password' ||
      pathname === '/pricing' ||
      pathname === '/mobile-app'
    )
      return;

    const isPublicPath = pathname === '/login' || pathname === '/register';
    const isLandingPage = pathname === '/';
    const isAdminPath = pathname.startsWith('/admin');

    if (isAuthenticated) {
      const user = useAuthStore.getState().user;
      if (user?.role === 'SUPER_ADMIN') {
        if (isPublicPath || !isAdminPath) {
          router.push('/admin/dashboard');
        }
      } else if (user?.role === 'USER') {
        if (!USER_PATHS.some((p) => pathname.startsWith(p)) && !isLandingPage) {
          router.push('/dashboard');
        }
      } else {
        if (isAdminPath) {
          router.push('/dashboard');
        } else if (isPublicPath) {
          router.push('/dashboard');
        }
      }
    } else if (!isPublicPath && !isLandingPage) {
      router.push('/login');
    }
  }, [isAuthenticated, isLoading, pathname, router]);

  if (isLoading) {
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-zinc-950 text-white">
        <div className="flex flex-col items-center gap-4">
          <div className="h-12 w-12 animate-spin rounded-full border-4 border-t-emerald-500 border-zinc-800" />
          <h2 className="text-lg font-semibold tracking-wider text-zinc-400">Loading BillNova...</h2>
        </div>
      </div>
    );
  }

  return <>{children}</>;
}
