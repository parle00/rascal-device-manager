import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OperationDto } from '../../src/shared/types';
import { api, ApiError, connectionStore } from '../../src/client/lib/api';
import {
  STALL_AFTER_MS,
  clearTrackedOperation,
  loadTrackedOperation,
  operationToFollowFromError,
  pollIntervalMs,
  resolveOperationToTrack,
  saveTrackedOperation,
  secondsLeft,
  trackerView,
  type KeyValueStorage,
} from '../../src/client/lib/operationTracking';

class MemoryStorage implements KeyValueStorage {
  private m = new Map<string, string>();
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
}

const ID = '0b8f2f8e-1111-4c4c-9d9d-123456789abc';
const op = (over: Partial<OperationDto> = {}): OperationDto => ({
  id: ID,
  type: 'wifi.connect',
  status: 'running',
  stage: 'connecting',
  message: null,
  errorCode: null,
  history: [],
  result: null,
  deadlineAt: null,
  remainingSeconds: null,
  createdAt: '',
  updatedAt: '',
  finishedAt: null,
  ...over,
});

describe('operation recovery after a page reload', () => {
  it('persists the followed operation id and restores it in a new page', () => {
    const storage = new MemoryStorage();
    saveTrackedOperation({ id: ID, type: 'wifi.connect', label: 'Lab-IoT', savedAt: Date.now() }, storage);
    // "reload": a fresh module state only has storage
    const restored = loadTrackedOperation(storage);
    expect(restored).toMatchObject({ id: ID, type: 'wifi.connect', label: 'Lab-IoT' });
    expect(resolveOperationToTrack(restored, [])).toEqual({ id: ID, type: 'wifi.connect' });
    clearTrackedOperation(storage);
    expect(loadTrackedOperation(storage)).toBeNull();
  });

  it('ignores corrupt or foreign storage content', () => {
    const storage = new MemoryStorage();
    storage.setItem('rdm-active-operation', '{"id":"../../etc","type":"wifi.connect"}');
    expect(loadTrackedOperation(storage)).toBeNull();
    storage.setItem('rdm-active-operation', 'not json');
    expect(loadTrackedOperation(storage)).toBeNull();
  });

  it('without a stored id, follows a network operation the backend reports as running', () => {
    const scan = op({ id: '11111111-1111-4111-8111-111111111111', type: 'wifi.scan' });
    const ap = op({ id: '22222222-2222-4222-8222-222222222222', type: 'ap.config', status: 'awaiting_confirmation' });
    const connect = op({ id: '33333333-3333-4333-8333-333333333333' });
    expect(resolveOperationToTrack(null, [scan, ap])).toBeNull();
    expect(resolveOperationToTrack(null, [scan, connect])).toEqual({ id: connect.id, type: 'wifi.connect' });
  });
});

describe('HTTP 409 handling', () => {
  it('follows the running operation instead of failing', () => {
    const err = new ApiError(409, 'OPERATION_IN_PROGRESS', 'busy', { operationId: ID });
    expect(operationToFollowFromError(err)).toBe(ID);
  });

  it('does not follow internal lock holders or unrelated errors', () => {
    expect(operationToFollowFromError(new ApiError(409, 'OPERATION_IN_PROGRESS', 'busy', { operationId: null, holder: 'startup-recovery' }))).toBeNull();
    expect(operationToFollowFromError(new ApiError(409, 'CONFLICT', 'guard pending', { guardPending: true }))).toBeNull();
    expect(operationToFollowFromError(new Error('x'))).toBeNull();
  });
});

describe('temporary loss of the device', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
    connectionStore.set(false);
  });

  it('marks the device unreachable on network errors and recovers on the next answer', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch')) as never;
    await expect(api.get(`/operations/${ID}`)).rejects.toMatchObject({ code: 'NETWORK_ERROR', status: 0 });
    expect(connectionStore.get()).toBe(true);
    expect(connectionStore.lostForMs()).toBeGreaterThanOrEqual(0);

    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true, data: op({ status: 'succeeded', stage: 'connected' }) }), { status: 200 })) as never;
    const data = await api.get<OperationDto>(`/operations/${ID}`);
    expect(data.status).toBe('succeeded');
    expect(connectionStore.get()).toBe(false);
    expect(connectionStore.lostForMs()).toBe(0);
  });

  it('shows "reconnecting" (not failure) while unreachable, "stalled" after a long time, and the real result afterwards', () => {
    const base = { trackedId: ID, connectionLost: false, lostForMs: 0 };
    expect(trackerView({ ...base, op: undefined })).toBe('starting');
    expect(trackerView({ ...base, op: op() })).toBe('running');
    expect(trackerView({ ...base, op: op(), connectionLost: true, lostForMs: 10_000 })).toBe('reconnecting');
    expect(trackerView({ ...base, op: op(), connectionLost: true, lostForMs: STALL_AFTER_MS })).toBe('stalled');
    // Back online: the backend's answer decides (here: rolled back after a failure).
    expect(trackerView({ ...base, op: op({ status: 'failed', stage: 'incorrect_password' }) })).toBe('finished');
    expect(trackerView({ ...base, trackedId: null, op: undefined })).toBe('idle');
  });

  it('polls gently while unreachable and stops when finished (no endless spinner)', () => {
    expect(pollIntervalMs('running', 0)).toBe(1000);
    expect(pollIntervalMs('reconnecting', 5000)).toBe(2500);
    expect(pollIntervalMs('reconnecting', 120_000)).toBe(5000);
    expect(pollIntervalMs('finished', 0)).toBe(false);
    expect(pollIntervalMs('idle', 0)).toBe(false);
  });
});

describe('countdowns from server-computed remaining time', () => {
  it('does not depend on the device wall clock', () => {
    // The device may believe it is 12 Oct while the phone knows it is 29 Nov.
    const receivedAt = 1_000_000;
    expect(secondsLeft(120, receivedAt, receivedAt)).toBe(120);
    expect(secondsLeft(120, receivedAt, receivedAt + 30_500)).toBe(90);
    expect(secondsLeft(120, receivedAt, receivedAt + 500_000)).toBe(0);
    expect(secondsLeft(null, receivedAt, receivedAt)).toBe(0);
  });
});

describe('1.1.2: busy state, 409 handling, cleanup, request timeouts', () => {
  const lock = (held: boolean, operationId: string | null, receivedAt: number) => ({ held, operationId, receivedAt });

  it('enables Connect as soon as the backend holds no lock (finished operations never block)', async () => {
    const { computeBusy } = await import('../../src/client/lib/operationTracking');
    const now = 100_000;
    expect(computeBusy({ lock: lock(false, null, now), nowMs: now, view: 'finished', guardPending: false })).toBe(false);
    expect(computeBusy({ lock: lock(true, ID, now), nowMs: now, view: 'idle', guardPending: false })).toBe(true);
    // Stale lock data (e.g. from before a mobile-data detour) does not keep the button disabled.
    expect(computeBusy({ lock: lock(true, ID, now - 60_000), nowMs: now, view: 'idle', guardPending: false })).toBe(false);
    expect(computeBusy({ lock: null, nowMs: now, view: 'idle', guardPending: false })).toBe(false);
    // Unknown while the device is unreachable, and the safety lock after a failed rollback.
    expect(computeBusy({ lock: lock(false, null, now), nowMs: now, view: 'reconnecting', guardPending: false })).toBe(true);
    expect(computeBusy({ lock: lock(false, null, now), nowMs: now, view: 'idle', guardPending: true })).toBe(true);
  });

  it('after 409 follows the operation holding the lock, or allows a retry when none does', async () => {
    const { resolveAfterConflict } = await import('../../src/client/lib/operationTracking');
    const conflict = new ApiError(409, 'OPERATION_IN_PROGRESS', 'busy', { operationId: null });
    expect(resolveAfterConflict(new ApiError(409, 'OPERATION_IN_PROGRESS', 'busy', { operationId: ID }), null)).toEqual({ follow: ID });
    expect(resolveAfterConflict(conflict, { held: true, operationId: ID })).toEqual({ follow: ID });
    expect(resolveAfterConflict(conflict, { held: false, operationId: null })).toEqual({ retry: true });
    expect(resolveAfterConflict(conflict, null)).toEqual({ wait: true });
  });

  it('removes stale stored operations', async () => {
    const storage = new MemoryStorage();
    saveTrackedOperation({ id: ID, type: 'wifi.connect', label: 'x', savedAt: Date.now() - 7 * 3600_000 }, storage);
    expect(loadTrackedOperation(storage)).toBeNull();
    expect(storage.getItem('rdm-active-operation')).toBeNull();
  });

  it('times out hanging requests (phone on mobile data) and reports the device as unreachable', async () => {
    vi.useFakeTimers();
    const realFetch = globalThis.fetch;
    globalThis.fetch = vi.fn((_url: string, init: RequestInit) => new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))) as never;
    try {
      const p = api.get('/wifi/status').catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(8100);
      const err = await p;
      expect(err).toMatchObject({ code: 'NETWORK_ERROR' });
      expect(connectionStore.get()).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
      connectionStore.set(false);
      vi.useRealTimers();
    }
  });
});
