import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { OperationDto, OperationType, WifiStatusDto } from '@shared/types';
import { api, ApiError, connectionStore } from '@/lib/api';
import { useConnectionLost } from '@/hooks/useConnectionLost';
import { useNow } from '@/hooks/useNow';
import { pollingMode } from '@/lib/pollingMode';
import { qk } from '@/hooks/queries';
import {
  clearTrackedOperation,
  computeBusy,
  isTerminalStatus,
  loadTrackedOperation,
  pollIntervalMs,
  resolveAfterConflict,
  saveTrackedOperation,
  trackerView,
  type TrackerView,
} from '@/lib/operationTracking';

interface TrackerContextValue {
  trackedId: string | null;
  trackedType: OperationType | null;
  label: string;
  op: OperationDto | undefined;
  view: TrackerView;
  lostForMs: number;
  /** Network actions must be disabled (backend lock held, guard recovery pending, or unknown). */
  busy: boolean;
  track: (id: string, type: OperationType, label?: string) => void;
  dismiss: () => void;
  /** After HTTP 409: re-read the backend lock, then follow its operation or allow a retry. */
  handleConflict: (err: unknown, type: OperationType, label?: string) => Promise<{ decision: 'follow' | 'retry' | 'wait'; id: string | null }>;
  registerInlineView: () => () => void;
  inlineViews: number;
}

const TrackerContext = createContext<TrackerContextValue | null>(null);

/**
 * Follows one network operation across dialogs, page reloads, mobile-data detours and temporary
 * loss of the device's Wi-Fi. The backend is the single source of truth: the browser only keeps
 * the operation id, and "busy" comes from the backend's network lock — never from cached state.
 */
export function OperationTrackerProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const lost = useConnectionLost();
  const now = useNow(1000);
  const [tracked, setTracked] = useState<{ id: string; type: OperationType; label: string } | null>(null);
  const [inlineViews, setInlineViews] = useState(0);
  const resolvedOnce = useRef(false);
  const lostForMs = lost ? connectionStore.lostForMs() : 0;

  // Backend lock + guard state (shared cache key with the Wi-Fi screens).
  const status = useQuery({
    queryKey: qk.wifiStatus,
    queryFn: () => api.get<WifiStatusDto>('/wifi/status'),
    refetchInterval: () => pollingMode.pick(2000, 10_000),
  });

  const opQuery = useQuery({
    queryKey: ['operation', tracked?.id ?? 'none'],
    queryFn: () => api.get<OperationDto>(`/operations/${tracked!.id}`),
    enabled: !!tracked,
    retry: (count, err) => !(err instanceof ApiError && err.status === 404) && count < 1_000_000,
    retryDelay: (attempt) => Math.min(5000, 1000 * 2 ** Math.min(attempt, 3)),
    refetchInterval: (q) => {
      const view = trackerView({ trackedId: tracked?.id ?? null, op: q.state.data, connectionLost: connectionStore.get(), lostForMs: connectionStore.lostForMs() });
      return pollIntervalMs(view, connectionStore.lostForMs());
    },
  });

  // Device reachable again / tab visible / browser online: re-read the real state immediately.
  useEffect(() => {
    let wasLost = connectionStore.get();
    const refetchAll = () => void qc.refetchQueries({ type: 'active' });
    const unsub = connectionStore.subscribe(() => {
      const isLost = connectionStore.get();
      if (wasLost && !isLost) refetchAll();
      wasLost = isLost;
    });
    const onVisible = () => document.visibilityState === 'visible' && refetchAll();
    window.addEventListener('online', refetchAll);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      unsub();
      window.removeEventListener('online', refetchAll);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [qc]);

  // Restore after a reload: stored id first; otherwise the operation holding the backend lock.
  useEffect(() => {
    if (resolvedOnce.current || tracked) return;
    const stored = loadTrackedOperation();
    if (stored) {
      resolvedOnce.current = true;
      setTracked({ id: stored.id, type: stored.type, label: stored.label });
      return;
    }
    const lock = status.data?.networkLock;
    if (!lock) return;
    resolvedOnce.current = true;
    if (lock.held && lock.operationId) setTracked({ id: lock.operationId, type: 'wifi.connect', label: '' });
  }, [status.data, tracked]);

  useEffect(() => {
    if (opQuery.error instanceof ApiError && opQuery.error.status === 404) {
      clearTrackedOperation();
      setTracked(null);
    }
  }, [opQuery.error]);

  const finishedId = useRef<string | null>(null);
  useEffect(() => {
    const op = opQuery.data;
    if (!op || !isTerminalStatus(op) || finishedId.current === op.id) return;
    finishedId.current = op.id;
    clearTrackedOperation();
    void qc.invalidateQueries({ queryKey: ['wifi'] });
    void qc.invalidateQueries({ queryKey: ['ap'] });
    void qc.invalidateQueries({ queryKey: ['dashboard'] });
  }, [opQuery.data, qc]);

  const track = useCallback((id: string, type: OperationType, label = '') => {
    finishedId.current = null;
    saveTrackedOperation({ id, type, label, savedAt: Date.now() });
    setTracked({ id, type, label });
  }, []);

  const dismiss = useCallback(() => {
    clearTrackedOperation();
    setTracked(null);
  }, []);

  const handleConflict = useCallback(
    async (err: unknown, type: OperationType, label = '') => {
      const fresh = await qc.fetchQuery({ queryKey: qk.wifiStatus, queryFn: () => api.get<WifiStatusDto>('/wifi/status'), staleTime: 0 }).catch(() => null);
      const decision = resolveAfterConflict(err, fresh?.networkLock ?? null);
      if ('follow' in decision) {
        track(decision.follow, type, label);
        return { decision: 'follow' as const, id: decision.follow };
      }
      return { decision: 'retry' in decision ? ('retry' as const) : ('wait' as const), id: null };
    },
    [qc, track],
  );

  const registerInlineView = useCallback(() => {
    setInlineViews((n) => n + 1);
    return () => setInlineViews((n) => n - 1);
  }, []);

  const op = tracked && opQuery.data?.id === tracked.id ? opQuery.data : undefined;
  const view = trackerView({ trackedId: tracked?.id ?? null, op, connectionLost: lost, lostForMs });
  const lock = status.data && !status.isError ? { held: status.data.networkLock.held, operationId: status.data.networkLock.operationId, receivedAt: status.dataUpdatedAt } : null;
  const busy = computeBusy({ lock, nowMs: now, view, guardPending: !!status.data?.networkGuard.pending && !status.isError });

  useEffect(() => {
    pollingMode.set(busy || view === 'running' || view === 'starting' || view === 'reconnecting');
  }, [busy, view]);

  const value = useMemo<TrackerContextValue>(
    () => ({
      trackedId: tracked?.id ?? null,
      trackedType: tracked?.type ?? null,
      label: tracked?.label ?? '',
      op,
      view,
      lostForMs,
      busy,
      track,
      dismiss,
      handleConflict,
      registerInlineView,
      inlineViews,
    }),
    [tracked, op, view, lostForMs, busy, track, dismiss, handleConflict, registerInlineView, inlineViews],
  );
  return <TrackerContext.Provider value={value}>{children}</TrackerContext.Provider>;
}

export function useOperationTracker(): TrackerContextValue {
  const ctx = useContext(TrackerContext);
  if (!ctx) throw new Error('useOperationTracker must be used inside OperationTrackerProvider');
  return ctx;
}

export function useInlineOperationView(enabled: boolean): void {
  const { registerInlineView } = useOperationTracker();
  useEffect(() => (enabled ? registerInlineView() : undefined), [enabled, registerInlineView]);
}
