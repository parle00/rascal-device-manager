import { describe, expect, it } from 'vitest';
import type { AccessPointConfigDto, OperationDto } from '../../src/shared/types';
import { deriveRollbackSteps, deriveSteps } from '../../src/client/features/wifi/ConnectionProgress';
import { passwordStrength } from '../../src/client/features/settings/ChangePasswordForm';
import { validateApForm } from '../../src/client/features/access-point/AccessPointPage';
import { formatBytes, formatDuration, secondsUntil } from '../../src/client/lib/format';

const op = (status: OperationDto['status'], stage: string, stages: string[]): OperationDto => ({
  id: 'x',
  type: 'wifi.connect',
  status,
  stage,
  message: null,
  errorCode: null,
  history: stages.map((s) => ({ stage: s, at: '2026-01-01T00:00:00Z' })),
  result: null,
  deadlineAt: null,
  remainingSeconds: null,
  createdAt: '',
  updatedAt: '',
  finishedAt: null,
});

describe('connection progress steps', () => {
  it('marks the active step while connecting', () => {
    const steps = deriveSteps(op('running', 'authenticating', ['queued', 'backing_up', 'disconnecting', 'connecting', 'authenticating']), true);
    expect(steps.map((s) => `${s.stage}:${s.state}`)).toEqual([
      'disconnecting:done',
      'connecting:done',
      'authenticating:active',
      'obtaining_ip:pending',
      'verifying_connection:pending',
      'verifying_internet:pending',
      'committing:pending',
    ]);
  });

  it('announces the AP channel steps before they happen when a channel change is expected', () => {
    const steps = deriveSteps(op('running', 'disconnecting', ['queued', 'backing_up', 'disconnecting']), true, true);
    expect(steps.slice(0, 3).map((s) => `${s.stage}:${s.state}`)).toEqual(['disconnecting:active', 'aligning_channel:pending', 'verifying_ap:pending']);
  });

  it('marks the failing step on incorrect password, also while the rollback runs', () => {
    const history = ['queued', 'disconnecting', 'connecting', 'authenticating', 'incorrect_password', 'rolling_back', 'restoring_wifi'];
    const running = deriveSteps(op('running', 'restoring_wifi', history), true);
    expect(running.find((s) => s.stage === 'authenticating')?.state).toBe('failed');
    const done = deriveSteps(op('failed', 'incorrect_password', [...history, 'verifying_rollback', 'incorrect_password']), true);
    expect(done.find((s) => s.stage === 'authenticating')?.state).toBe('failed');
    expect(done.find((s) => s.stage === 'obtaining_ip')?.state).toBe('pending');
  });

  it('shows the AP steps and skips authentication for open networks', () => {
    const steps = deriveSteps(
      op('succeeded', 'connected_no_internet', ['queued', 'disconnecting', 'aligning_channel', 'verifying_ap', 'connecting', 'obtaining_ip', 'verifying_connection', 'verifying_internet', 'committing', 'connected_no_internet']),
      false,
    );
    expect(steps.map((s) => s.stage)).toEqual(['disconnecting', 'aligning_channel', 'verifying_ap', 'connecting', 'obtaining_ip', 'verifying_connection', 'verifying_internet', 'committing']);
    expect(steps.every((s) => s.state === 'done')).toBe(true);
  });

  it('never shows unverified rollback steps as succeeded (operations without step results)', () => {
    const failed = { ...op('failed', 'incorrect_password', ['connecting', 'incorrect_password', 'rolling_back', 'restoring_wifi', 'verifying_rollback', 'guard_rollback', 'incorrect_password']) };
    failed.result = { rollbackVerified: false } as never;
    const rb = deriveRollbackSteps(failed as never);
    // 1.1.2 showed green ticks here although the rollback failed; the real per-step result is unknown.
    expect(rb.map((s) => `${s.stage}:${s.state}`)).toEqual(['rolling_back:unknown', 'restoring_wifi:unknown', 'verifying_rollback:unknown', 'guard_rollback:failed']);
    failed.result = { rollbackVerified: true } as never;
    expect(deriveRollbackSteps(failed as never).every((s) => s.state === 'done')).toBe(true);
  });

  it('shows the reported outcome of every rollback step: ok, failed, timeout, skipped, recovered', () => {
    const failed = { ...op('failed', 'channel_alignment_failed', ['aligning_channel', 'channel_alignment_failed', 'rolling_back', 'restoring_ap', 'guard_rollback', 'channel_alignment_failed']) };
    const step = (id: string, status: string, source = 'panel') => ({ id, label: id, status, detail: status === 'ok' ? null : `${id} ${status}`, durationMs: 1, source });
    failed.result = {
      rollbackVerified: false,
      rollbackSteps: [
        step('disconnect_target', 'ok'),
        step('restore_ap', 'timeout'),
        step('restore_wifi', 'skipped'),
        step('verify', 'skipped'),
        step('guard_rollback', 'failed', 'guard'),
        step('ap_start', 'failed', 'guard'),
        step('later_recovery', 'recovered', 'guard'),
      ],
    } as never;
    const rb = deriveRollbackSteps(failed as never);
    expect(rb.map((s) => `${s.stage}:${s.state}`)).toEqual([
      'disconnect_target:done',
      'restore_ap:timeout',
      'restore_wifi:skipped',
      'verify:skipped',
      'guard_rollback:failed',
      'ap_start:failed',
      'later_recovery:recovered',
    ]);
    expect(rb.find((s) => s.stage === 'restore_ap')!.detail).toBe('restore_ap timeout');
  });
});

describe('form helpers', () => {
  const config: AccessPointConfigDto = { interface: 'ap0', ssid: 'Rascal-Device', security: 'wpa2-psk', hasPassword: true, ipAddress: '192.168.1.1', subnetMask: '255.255.255.0', dhcpStart: '192.168.1.10', dhcpEnd: '192.168.1.200', channel: 6, band: '2.4GHz', frequencyMhz: 2437, countryCode: 'TR' };
  const form = { ssid: 'Rascal-Device', security: 'wpa2-psk' as const, password: '', band: '2.4GHz' as const, channel: 6, ipAddress: '192.168.1.1', subnetMask: '255.255.255.0', dhcpStart: '192.168.1.10', dhcpEnd: '192.168.1.200' };

  it('validates the AP form like the server', () => {
    expect(validateApForm(form, config)).toEqual({});
    expect(validateApForm({ ...form, dhcpStart: '10.0.0.1' }, config)).toHaveProperty('dhcpStart');
    expect(validateApForm({ ...form, ipAddress: '192.168.1.20' }, config)).toHaveProperty('ipAddress');
    expect(validateApForm({ ...form, password: 'short' }, config)).toHaveProperty('password');
    expect(validateApForm(form, { ...config, security: 'open' })).toHaveProperty('password');
  });

  it('rates password strength', () => {
    expect(passwordStrength('abc').score).toBe(0);
    expect(passwordStrength('Abcdefgh1!xyzq').score).toBe(4);
  });

  it('formats values', () => {
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(null)).toBe('—');
    expect(formatDuration(90061)).toBe('1d 1h 1m');
    expect(formatDuration(59)).toBe('59s');
    expect(secondsUntil(new Date(Date.now() + 10_500).toISOString())).toBe(11);
  });
});
