import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { OperationDto, OperationType } from '@shared/types';
import { api, ApiError } from '@/lib/api';
import { useConnectionLost } from '@/hooks/useConnectionLost';
import { useNow } from '@/hooks/useNow';
import { connectionStore } from '@/lib/api';
import {
  NETWORK_OPERATION_TYPES,
  clearTrackedOperation,
  isTerminalStatus,
  loadTrackedOperation,
  pollIntervalMs,
  resolveOperationToTrack,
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
  /** A network operation is running (or an AP change awaits confirmation): block new ones. */
  busy: boolean;
  track: (id: string, type: OperationType, label?: string) => void;
  dismiss: () => void;
  /** Number of mounted inline views (dialogs) showing the tracked operation. */
  registerInlineView: () => () => void;
  inlineViews: number;
}

const TrackerContext = createContext<TrackerContextValue | null>(null);

/**
 * Follows one network operation across dialogs, page reloads and temporary loss of the device's
 * Wi-Fi. The backend is the source of truth; the browser only remembers the operation id.
 */
export function OperationTrackerProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const lost = useConnectionLost();
  const now = useNow(1000);
  const [tracked, setTracked] = useState<{ id: string; type: OperationType; label: string } | null>(null);
  const [inlineViews, setInlineViews] = useState(0);
  const resolvedOnce = useRef(false);
  const lostForMs = lost ? connectionStore.lostForMs() : 0;
  void now; // re-render every second while unreachable so lostForMs advances

  const active = useQuery({
    queryKey: ['operations', 'active'],
    queryFn: () => api.get<OperationDto[]>('/operations?active=true'),
    refetchInterval: 4000,
  });

  const opQuery = useQuery({
    queryKey: ['operation', tracked?.id ?? 'none'],
    queryFn: () => api.get<OperationDto>(`/operations/${tracked!.id}`),
    enabled: !!tracked,
    // Network errors are expected while the AP restarts: keep retrying, gently.
    retry: (count, err) => !(err instanceof ApiError && err.status === 404) && count < 1_000_000,
    retryDelay: (attempt) => Math.min(5000, 1000 * 2 ** Math.min(attempt, 3)),
    refetchInterval: (q) => {
      const op = q.state.data;
      const view = trackerView({ trackedId: tracked?.id ?? null, op, connectionLost: connectionStore.get(), lostForMs: connectionStore.lostForMs() });
      return pollIntervalMs(view, connectionStore.lostForMs());
    },
  });

  // Back online: poll immediately instead of waiting for the next backoff step.
  useEffect(() => {
    const onOnline = () => void qc.refetchQueries({ type: 'active' });
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [qc]);

  // Restore after a page reload: stored id first, otherwise an active network operation.
  useEffect(() => {
    if (resolvedOnce.current || tracked) return;
    const stored = loadTrackedOperation();
    if (stored) {
      resolvedOnce.current = true;
      setTracked({ id: stored.id, type: stored.type, label: stored.label });
      return;
    }
    if (!active.data) return;
    resolvedOnce.current = true;
    const pick = resolveOperationToTrack(null, active.data);
    if (pick) setTracked({ id: pick.id, type: pick.type, label: '' });
  }, [active.data, tracked]);

  // The operation vanished (pruned) → stop following it.
  useEffect(() => {
    if (opQuery.error instanceof ApiError && opQuery.error.status === 404) {
      clearTrackedOperation();
      setTracked(null);
    }
  }, [opQuery.error]);

  // Finished: stop persisting it and refresh everything that depends on network state.
  const finishedId = useRef<string | null>(null);
  useEffect(() => {
    const op = opQuery.data;
    if (!op || !isTerminalStatus(op) || finishedId.current === op.id) return;
    finishedId.current = op.id;
    clearTrackedOperation();
    void qc.invalidateQueries({ queryKey: ['wifi'] });
    void qc.invalidateQueries({ queryKey: ['ap'] });
    void qc.invalidateQueries({ queryKey: ['dashboard'] });
    void qc.invalidateQueries({ queryKey: ['operations', 'active'] });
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

  const registerInlineView = useCallback(() => {
    setInlineViews((n) => n + 1);
    return () => setInlineViews((n) => n - 1);
  }, []);

  const op = tracked && opQuery.data?.id === tracked.id ? opQuery.data : undefined;
  const view = trackerView({ trackedId: tracked?.id ?? null, op, connectionLost: lost, lostForMs });
  const backendBusy = (active.data ?? []).some((o) => NETWORK_OPERATION_TYPES.includes(o.type) && (o.status === 'running' || o.status === 'awaiting_confirmation'));
  const busy = backendBusy || view === 'starting' || view === 'running' || view === 'reconnecting' || view === 'stalled';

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
      registerInlineView,
      inlineViews,
    }),
    [tracked, op, view, lostForMs, busy, track, dismiss, registerInlineView, inlineViews],
  );
  return <TrackerContext.Provider value={value}>{children}</TrackerContext.Provider>;
}

export function useOperationTracker(): TrackerContextValue {
  const ctx = useContext(TrackerContext);
  if (!ctx) throw new Error('useOperationTracker must be used inside OperationTrackerProvider');
  return ctx;
}

/** Mount in a dialog that renders the tracked operation itself (hides the floating panel). */
export function useInlineOperationView(enabled: boolean): void {
  const { registerInlineView } = useOperationTracker();
  useEffect(() => (enabled ? registerInlineView() : undefined), [enabled, registerInlineView]);
}
