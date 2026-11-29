import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { SessionInfoDto } from '@shared/types';
import { api, ApiError, onAuthError, setCsrfToken } from '@/lib/api';
import { useToast } from '@/components/ui';

type Status = 'loading' | 'authenticated' | 'anonymous';

interface AuthContextValue {
  status: Status;
  session: SessionInfoDto | null;
  login: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  updateSession: (s: SessionInfoDto) => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status>('loading');
  const [session, setSession] = useState<SessionInfoDto | null>(null);
  const statusRef = useRef<Status>('loading');
  const qc = useQueryClient();
  const toast = useToast();

  const apply = useCallback((s: SessionInfoDto | null) => {
    setSession(s);
    setCsrfToken(s?.csrfToken ?? null);
    const next: Status = s ? 'authenticated' : 'anonymous';
    statusRef.current = next;
    setStatus(next);
  }, []);

  const refresh = useCallback(async () => {
    try {
      apply(await api.get<SessionInfoDto>('/auth/me'));
    } catch (err) {
      if (err instanceof ApiError && err.code === 'NETWORK_ERROR' && statusRef.current === 'loading') {
        // Device unreachable during initial load: retry shortly instead of showing login.
        setTimeout(() => void refresh(), 3000);
        return;
      }
      apply(null);
    }
  }, [apply]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    onAuthError((code) => {
      if (code === 'PASSWORD_CHANGE_REQUIRED') {
        void refresh();
        return;
      }
      if (statusRef.current === 'authenticated') {
        toast.warning('Session expired', 'Please sign in again.');
        qc.clear();
        apply(null);
      }
    });
  }, [apply, qc, refresh, toast]);

  const login = useCallback(
    async (username: string, password: string) => {
      apply(await api.post<SessionInfoDto>('/auth/login', { username, password }));
    },
    [apply],
  );

  const logout = useCallback(async () => {
    try {
      await api.post('/auth/logout');
    } finally {
      qc.clear();
      apply(null);
    }
  }, [apply, qc]);

  const value = useMemo(() => ({ status, session, login, logout, updateSession: apply }), [status, session, login, logout, apply]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
