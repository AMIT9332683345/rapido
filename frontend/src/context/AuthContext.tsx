import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { api, errorMessage } from '../lib/api';
import { clearSession, loadSession, saveSession } from '../lib/session';
import type { Role, Session, UserProfile, Vehicle } from '../types';
import { useToast } from './ToastContext';

interface LoginResponse {
  token: string;
  role: Role;
  user: UserProfile;
}

interface OtpRequestResult {
  demoOtp?: string;
  requestId: string;
  expiresInSeconds: number;
  resendInSeconds: number;
  registrationRequired: boolean;
}

interface AuthValue {
  session: Session | null;
  user: UserProfile | null;
  role: Role | null;
  isAuthenticated: boolean;
  isRestoringSession: boolean;
  login: (mobile: string, password: string) => Promise<Session>;
  requestOtp: (
    role: 'customer' | 'rider',
    mobile: string,
    intent?: 'login' | 'registration',
  ) => Promise<OtpRequestResult>;
  verifyOtp: (
    role: 'customer' | 'rider',
    mobile: string,
    otp: string,
    requestId: string,
    intent?: 'login' | 'registration',
    registration?: { name: string; vehicle?: Vehicle },
  ) => Promise<Session>;
  refresh: () => Promise<void>;
  mergeUser: (patch: Partial<UserProfile>) => void;
  logout: () => void;
}

const AuthContext = createContext<AuthValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(() => loadSession());
  const [isRestoringSession, setIsRestoringSession] = useState(true);
  const toast = useToast();

  const logout = useCallback(() => {
    clearSession();
    setSession(null);
  }, []);

  useEffect(() => {
    const onExpired = () => {
      setSession(null);
      toast.warning('Your session expired. Please sign in again.', 'Signed out');
    };
    window.addEventListener('flash:session-expired', onExpired);
    return () => window.removeEventListener('flash:session-expired', onExpired);
  }, [toast]);

  const persist = useCallback((next: Session) => {
    saveSession(next);
    setSession(next);
    return next;
  }, []);

  const login = useCallback(async (mobile: string, password: string) => {
    const result = await api.post<LoginResponse>(
      '/auth/admin/login',
      { mobile, password },
      { auth: false },
    );
    return persist({ token: result.token, role: result.role, user: { ...result.user, role: result.role } });
  }, [persist]);

  const requestOtp = useCallback(async (
    role: 'customer' | 'rider',
    mobile: string,
    intent: 'login' | 'registration' = 'login',
  ) => api.post<OtpRequestResult>(`/auth/${role}/request-otp`, { mobile, intent }, { auth: false }), []);
  const verifyOtp = useCallback(async (
    role: 'customer' | 'rider',
    mobile: string,
    otp: string,
    requestId: string,
    intent: 'login' | 'registration' = 'login',
    registration?: { name: string; vehicle?: Vehicle },
  ) => {
    const result = await api.post<LoginResponse>(
      `/auth/${role}/verify-otp`,
      { mobile, otp, requestId, intent, ...registration },
      { auth: false },
    );
    return persist({ token: result.token, role: result.role, user: { ...result.user, role: result.role } });
  }, [persist]);

  const refresh = useCallback(async () => {
    if (!loadSession()) return;
    try {
      const me = await api.get<{ role: Role; user: UserProfile }>('/auth/me');
      setSession((current) => {
        if (!current) return current;
        const next: Session = {
          ...current,
          role: me.role,
          user: { ...current.user, ...me.user, role: me.role },
        };
        saveSession(next);
        return next;
      });
    } catch (error) {
      if ((error as { status?: number }).status === 401) {
        logout();
      } else {
        toast.error(errorMessage(error), 'Could not refresh your account');
      }
    }
  }, [logout, toast]);

  const mergeUser = useCallback((patch: Partial<UserProfile>) => {
    setSession((current) => {
      if (!current) return current;
      const next: Session = { ...current, user: { ...current.user, ...patch } };
      saveSession(next);
      return next;
    });
  }, []);

  useEffect(() => {
    let active = true;
    const restore = async () => {
      if (loadSession()) await refresh();
      if (active) setIsRestoringSession(false);
    };
    void restore();
    return () => {
      active = false;
    };
  }, [refresh]);

  const value = useMemo<AuthValue>(
    () => ({
      session,
      user: session?.user ?? null,
      role: session?.role ?? null,
      isAuthenticated: Boolean(session),
      isRestoringSession,
      login,
      requestOtp,
      verifyOtp,
      refresh,
      mergeUser,
      logout,
    }),
    [session, isRestoringSession, login, requestOtp, verifyOtp, refresh, mergeUser, logout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used inside AuthProvider');
  return context;
}
