import { create } from 'zustand';

interface User {
  id: string;
  tenantId: string | null;
  name: string;
  email: string;
  role: string;
  tenant?: {
    id: string;
    name: string;
    slug: string;
    gstin?: string;
    stateCode?: string;
    plan: string;
    subscriptionStatus?: string;
    planExpiresAt?: string | null;
    maxFreeInvoices?: number;
    planPrice?: number;
    upgradeRequested?: boolean;
    logoUrl?: string;
    customHeaderUrl?: string;
    address?: string;
    phone?: string;
    email?: string;
    invoiceTemplate?: string;
    bankAccountName?: string;
    bankAccountNumber?: string;
    bankIfsc?: string;
    upiId?: string;
    defaultNotes?: string | null;
    googleReviewUrl?: string | null;
    whatsappTemplate?: string | null;
    appointmentTemplate?: string | null;
    billingEnabled?: boolean;
    productsEnabled?: boolean;
    paymentsEnabled?: boolean;
    reportsEnabled?: boolean;
    purchasesEnabled?: boolean;
    quotationsEnabled?: boolean;
    creditNotesEnabled?: boolean;
    debitNotesEnabled?: boolean;
    challansEnabled?: boolean;
    accountingEnabled?: boolean;
    salesOrdersEnabled?: boolean;
    purchaseOrdersEnabled?: boolean;
    businessType?: string;
    trackInventory?: boolean;
    theme?: string;
  } | null;
}

interface AuthState {
  user: User | null;
  accessToken: string | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  setAuth: (user: User, accessToken: string, refreshToken: string) => void;
  updateUserTenant: (tenantData: Partial<User['tenant']>) => void;
  logout: () => void;
  hydrate: () => void;
}

export const useAuthStore = create<AuthState>((set) => ({
  user: null,
  accessToken: null,
  isAuthenticated: false,
  isLoading: true,

  setAuth: (user, accessToken, refreshToken) => {
    localStorage.setItem('accessToken', accessToken);
    localStorage.setItem('refreshToken', refreshToken);
    localStorage.setItem('user', JSON.stringify(user));
    set({ user, accessToken, isAuthenticated: true, isLoading: false });
  },

  updateUserTenant: (tenantData) => {
    set((state) => {
      if (!state.user) return state;
      const updatedUser = {
        ...state.user,
        tenant: {
          ...state.user.tenant,
          ...tenantData,
        } as any,
      };
      localStorage.setItem('user', JSON.stringify(updatedUser));
      return { user: updatedUser };
    });
  },

  logout: () => {
    localStorage.removeItem('accessToken');
    localStorage.removeItem('refreshToken');
    localStorage.removeItem('user');
    set({ user: null, accessToken: null, isAuthenticated: false, isLoading: false });
  },

  hydrate: () => {
    if (typeof window === 'undefined') return;
    const token = localStorage.getItem('accessToken');
    const userStr = localStorage.getItem('user');
    if (token && userStr) {
      try {
        const user = JSON.parse(userStr);
        set({ user, accessToken: token, isAuthenticated: true, isLoading: false });
      } catch {
        localStorage.removeItem('accessToken');
        localStorage.removeItem('refreshToken');
        localStorage.removeItem('user');
        set({ user: null, accessToken: null, isAuthenticated: false, isLoading: false });
      }
    } else {
      set({ isLoading: false });
    }
  },
}));
