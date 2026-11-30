import type { Role, Session } from '../types';

const KEY = 'suzzee.session.v1';
const LEGACY_KEY = 'amit.session.v1';

export function loadSession(): Session | null {
  try {
    const raw = localStorage.getItem(KEY) ?? localStorage.getItem(LEGACY_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Session;
    if (!parsed?.token || !parsed?.user?.id || !['customer', 'rider', 'admin'].includes(parsed.role)) {
      clearSession();
      return null;
    }
    const payload = parsed.token.split('.')[1];
    const { exp } = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as { exp?: number };
    if (typeof exp !== 'number' || exp * 1000 <= Date.now()) {
      clearSession();
      return null;
    }
    if (!localStorage.getItem(KEY)) saveSession(parsed);
    return parsed;
  } catch {
    clearSession();
    return null;
  }
}

export function saveSession(session: Session): void {
  localStorage.setItem(KEY, JSON.stringify(session));
}

export function clearSession(): void {
  localStorage.removeItem(KEY);
  localStorage.removeItem(LEGACY_KEY);
}

export function getToken(): string | null {
  return loadSession()?.token ?? null;
}

export function homeForRole(role: Role): string {
  if (role === 'rider') return '/rider';
  if (role === 'admin') return '/admin';
  return '/app';
}
