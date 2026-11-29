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
    saveTrackedOperation({ id: ID, type: 'wifi.connect', label: 'Lab-IoT', savedAt: 1 }, storage);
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
