import { describe, expect, it } from 'vitest';
import type { AccessPointConfigDto, OperationDto } from '../../src/shared/types';
import { deriveSteps } from '../../src/client/features/wifi/ConnectionProgress';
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
  createdAt: '',
  updatedAt: '',
  finishedAt: null,
});

describe('connection progress steps', () => {
  it('marks the active step while connecting', () => {
    const steps = deriveSteps(op('running', 'authenticating', ['queued', 'backing_up', 'connecting', 'authenticating']), true);
    expect(steps.map((s) => `${s.stage}:${s.state}`)).toEqual(['connecting:done', 'authenticating:active', 'obtaining_ip:pending', 'verifying_internet:pending']);
  });

  it('marks the failing step on incorrect password', () => {
    const steps = deriveSteps(op('failed', 'incorrect_password', ['queued', 'connecting', 'authenticating', 'incorrect_password', 'rolling_back', 'incorrect_password']), true);
    expect(steps.find((s) => s.stage === 'authenticating')?.state).toBe('failed');
    expect(steps.find((s) => s.stage === 'obtaining_ip')?.state).toBe('pending');
  });

  it('shows channel alignment and skips authentication for open networks', () => {
    const steps = deriveSteps(op('succeeded', 'connected_no_internet', ['queued', 'aligning_channel', 'connecting', 'obtaining_ip', 'verifying_internet', 'connected_no_internet']), false);
    expect(steps.map((s) => s.stage)).toEqual(['aligning_channel', 'connecting', 'obtaining_ip', 'verifying_internet']);
    expect(steps.every((s) => s.state === 'done')).toBe(true);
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
