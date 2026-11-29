import { TERMINAL_OPERATION_STATUSES, type OperationDto, type OperationType } from '@shared/types';
import { ApiError } from './api';

/**
 * Client-side bookkeeping for long-running network operations.
 *
 * The backend is the single source of truth: the browser only remembers WHICH operation it is
 * following (so a page reload or a temporary loss of the device's Wi-Fi can resume it) and asks
 * the backend for the real state. Nothing here assumes the OS will rejoin the Rascal-Device Wi-Fi.
 */

export const STORAGE_KEY = 'rdm-active-operation';
/** After this long without reaching the device, stop the spinner and say so plainly. */
export const STALL_AFTER_MS = 5 * 60_000;
export const NETWORK_OPERATION_TYPES: OperationType[] = ['wifi.connect', 'wifi.disconnect', 'ap.config'];

export interface StoredOperation {
  id: string;
  type: OperationType;
  label: string;
  /** Client clock, only used to show "started N minutes ago" if the device is unreachable. */
  savedAt: number;
}

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function storage(s?: KeyValueStorage): KeyValueStorage | null {
  if (s) return s;
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null; // private mode / blocked storage
  }
}

export function saveTrackedOperation(op: StoredOperation, s?: KeyValueStorage): void {
  try {
    storage(s)?.setItem(STORAGE_KEY, JSON.stringify(op));
  } catch {
    /* storage full / blocked: tracking still works until reload */
  }
}

export function loadTrackedOperation(s?: KeyValueStorage): StoredOperation | null {
  try {
    const raw = storage(s)?.getItem(STORAGE_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<StoredOperation>;
    if (typeof v.id !== 'string' || !UUID.test(v.id) || typeof v.type !== 'string') return null;
    return { id: v.id, type: v.type as OperationType, label: String(v.label ?? ''), savedAt: Number(v.savedAt) || 0 };
  } catch {
    return null;
  }
}

export function clearTrackedOperation(s?: KeyValueStorage): void {
  try {
    storage(s)?.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

export const isTerminalStatus = (op: Pick<OperationDto, 'status'> | null | undefined) => !!op && TERMINAL_OPERATION_STATUSES.includes(op.status);

/**
 * Which operation to follow after a page load: the one this browser started (even if finished —
 * the backend will tell us the result), otherwise any network operation the backend reports as
 * active (e.g. started from another device or by auto-connect).
 */
export function resolveOperationToTrack(stored: StoredOperation | null, activeOps: OperationDto[]): { id: string; type: OperationType } | null {
  if (stored) return { id: stored.id, type: stored.type };
  const active = activeOps.find((o) => NETWORK_OPERATION_TYPES.includes(o.type) && o.status === 'running');
  return active ? { id: active.id, type: active.type } : null;
}

/** On HTTP 409 OPERATION_IN_PROGRESS: the operation to follow instead of showing an error. */
export function operationToFollowFromError(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.code !== 'OPERATION_IN_PROGRESS') return null;
  const id = (err.details as { operationId?: unknown } | undefined)?.operationId;
  return typeof id === 'string' && UUID.test(id) ? id : null;
}

export type TrackerView = 'idle' | 'starting' | 'running' | 'reconnecting' | 'stalled' | 'finished';

/**
 * What the UI should show. "reconnecting" = the device is unreachable right now (often because
 * the AP is changing channel and the phone/computer dropped off its Wi-Fi); polling continues.
 * "stalled" = unreachable for a long time: no spinner, explain what to do.
 */
export function trackerView(input: { trackedId: string | null; op: OperationDto | undefined; connectionLost: boolean; lostForMs: number }): TrackerView {
  if (!input.trackedId) return 'idle';
  if (input.op && isTerminalStatus(input.op)) return 'finished';
  if (input.connectionLost) return input.lostForMs >= STALL_AFTER_MS ? 'stalled' : 'reconnecting';
  if (!input.op) return 'starting';
  return 'running';
}

/** Poll interval: quick while reachable, gentle while the device is unreachable. */
export function pollIntervalMs(view: TrackerView, lostForMs: number): number | false {
  if (view === 'finished' || view === 'idle') return false;
  if (view === 'reconnecting' || view === 'stalled') return lostForMs > 60_000 ? 5000 : 2500;
  return 1000;
}

/** Local countdown from a server-computed remaining time (the device's wall clock may be wrong). */
export function secondsLeft(remainingSeconds: number | null | undefined, receivedAtMs: number, nowMs: number): number {
  if (remainingSeconds === null || remainingSeconds === undefined) return 0;
  return Math.max(0, Math.ceil((receivedAtMs + remainingSeconds * 1000 - nowMs) / 1000));
}

export function operationTypeLabel(type: OperationType): string {
  switch (type) {
    case 'wifi.connect':
      return 'Wi-Fi connection';
    case 'wifi.disconnect':
      return 'Wi-Fi disconnect';
    case 'ap.config':
      return 'Access point change';
    default:
      return 'Operation';
  }
}
