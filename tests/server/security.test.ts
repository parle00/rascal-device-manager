import { describe, expect, it } from 'vitest';
import { CommandError, CommandRunner } from '../../src/server/utils/commandRunner';
import { deriveWpaPsk, hashPassword, verifyPassword } from '../../src/server/utils/crypto';
import { LoginRateLimiter } from '../../src/server/services/LoginRateLimiter';
import { Clock } from '../../src/server/utils/clock';
import { createLogger } from '../../src/server/utils/logger';
import { validateApConfig } from '../../src/server/services/AccessPointService';
import { computeApImpact } from '../../src/server/services/WifiService';
import { buildChannels } from '../../src/server/services/channelPolicy';
import { buildMockRadio } from '../../src/server/providers/mock/MockEnvironment';

describe('CommandRunner argument safety (no processes are started)', () => {
  const runner = new CommandRunner({ helperPath: '/usr/local/lib/rascal-device-manager/rascal-helper', useSudo: true, logger: createLogger('test') });

  it.each(['a b', 'x;rm -rf /', '$(id)', '`id`', 'a|b', "it's", 'a\nb', '', '>out', 'a&b'])('rejects unsafe argument %j', (arg) => {
    expect(() => CommandRunner.validateArgs([arg])).toThrow(CommandError);
  });

  it('accepts hex-encoded SSIDs and plain identifiers', () => {
    expect(() => CommandRunner.validateArgs([Buffer.from('My Wi-Fi; rm -rf /').toString('hex'), 'WPA-PSK', '12', 'rascal-ap.service'])).not.toThrow();
  });

  it('refuses binaries outside the allowlist', () => {
    expect(() => runner.run('/bin/sh', ['-c', 'id'])).toThrow(/not allowlisted/);
  });

  it('refuses unknown helper subcommands', () => {
    // @ts-expect-error intentionally invalid
    expect(() => runner.helper('rm', ['-rf'])).toThrow(/Unknown helper subcommand/);
  });

  it('requires an absolute helper path', () => {
    expect(() => new CommandRunner({ helperPath: 'rascal-helper', useSudo: true, logger: createLogger('t') })).toThrow();
  });
});

describe('crypto', () => {
  it('hashes and verifies passwords with scrypt', async () => {
    const hash = await hashPassword('correct horse battery');
    expect(hash).toMatch(/^scrypt\$16384\$8\$1\$/);
    expect(await verifyPassword('correct horse battery', hash)).toBe(true);
    expect(await verifyPassword('wrong', hash)).toBe(false);
    expect(await verifyPassword('x', 'garbage')).toBe(false);
  });

  it('derives the standard WPA PSK (IEEE 802.11i test vector)', async () => {
    expect(await deriveWpaPsk('password', 'IEEE')).toBe('f42c6fc52df0ebef9ebb4b90b38a5f902e83fe1b135a70e23aed762e9710a12e');
  });
});

describe('LoginRateLimiter', () => {
  it('locks a username after N failures and unlocks on success', () => {
    const l = new LoginRateLimiter({ maxAttempts: 3, windowMs: 60_000, lockoutMs: 60_000 }, new Clock());
    for (let i = 0; i < 3; i++) l.recordFailure('1.1.1.1', 'admin');
    expect(l.check('2.2.2.2', 'admin')).toBeGreaterThan(0);
    expect(l.check('2.2.2.2', 'other')).toBe(0);
    l.recordSuccess('2.2.2.2', 'admin');
    expect(l.check('2.2.2.2', 'admin')).toBe(0);
  });
});

describe('domain rules', () => {
  it('computes AP channel impact for a single radio from the hardware capabilities', () => {
    const caps = (profile: 'bcm43455' | 'no-dfs', experimental = true) => {
      const r = buildMockRadio(profile);
      const regulatory = {
        global: { alpha2: 'TR', dfsRegion: 'DFS-ETSI', kind: 'country' as const },
        phy: null,
        configuredCountry: 'TR',
        matchesConfigured: true,
        countryIeSuspected: false,
        note: null,
        history: [],
      };
      const policy = { dfsOffload: r.dfsOffload, country: r.country, dfsMaxCacSeconds: 120, dfsExperimental: experimental, regulatory, quarantine: [] };
      return {
        phy: 'phy0',
        country: r.country,
        dfsRegion: r.dfsRegion,
        dfsOffload: r.dfsOffload,
        dfsOffloadVerified: null,
        dfsExperimental: experimental,
        regulatory,
        quarantine: [],
        lastApStart: null,
        channelSwitch: true,
        maxConcurrentChannels: 1,
        mode: 'shared' as const,
        dfsMaxCacSeconds: 120,
        channels: buildChannels(r.channels, policy),
        detectedAt: '',
        source: 'mock' as const,
      };
    };
    const ap = { channel: 6, band: '2.4GHz' as const };
    const dfs = caps('bcm43455');
    expect(computeApImpact(6, '2.4GHz', ap, dfs)).toBe('none');
    expect(computeApImpact(1, '2.4GHz', ap, dfs)).toBe('channel-change');
    expect(computeApImpact(36, '5GHz', ap, dfs)).toBe('band-change');
    expect(computeApImpact(100, '5GHz', ap, dfs)).toBe('band-change'); // DFS opt-in with offload: allowed (after CAC)
    expect(computeApImpact(100, '5GHz', ap, caps('bcm43455', false))).toBe('unsupported'); // 1.1.3 default: DFS off
    expect(computeApImpact(36, '5GHz', ap, caps('bcm43455', false))).toBe('band-change'); // non-DFS 5 GHz unaffected
    expect(computeApImpact(100, '5GHz', ap, caps('no-dfs'))).toBe('unsupported'); // no radar detection for the AP
    expect(computeApImpact(144, '5GHz', ap, dfs)).toBe('unsupported'); // disabled in TR
    expect(computeApImpact(37, '6GHz', ap, dfs)).toBe('unsupported');
  });

  it('validates AP addressing', () => {
    const base = { ssid: 'X', security: 'wpa2-psk' as const, passphrase: 'abcdefgh', ipAddress: '192.168.1.1', subnetMask: '255.255.255.0', dhcpStart: '192.168.1.10', dhcpEnd: '192.168.1.200', channel: 6, band: '2.4GHz' as const, countryCode: 'TR' };
    expect(validateApConfig(base)).toEqual([]);
    expect(validateApConfig({ ...base, dhcpEnd: '192.168.1.5' }).map((i) => i.path)).toContain('dhcpEnd');
    expect(validateApConfig({ ...base, ipAddress: '192.168.1.255' }).map((i) => i.path)).toContain('ipAddress');
    expect(validateApConfig({ ...base, channel: 36 }).map((i) => i.path)).toContain('channel');
    expect(validateApConfig({ ...base, passphrase: 'short' }).map((i) => i.path)).toContain('password');
  });
});
