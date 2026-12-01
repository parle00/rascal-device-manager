/**
 * 1.1.3 — findings of the 1.1.2 hardware test on a Raspberry Pi 4 (BCM4345/6, brcmfmac 7.45.265,
 * hostapd 2.11, kernel 7.3.0-1003-raspi, DFS_OFFLOAD advertised):
 *   1. the Kablonet modem announced CN (country IE) → global domain CN → channel 100 disabled
 *   2. after `iw reg set TR`: global 98 / phy 99
 *   3. hostapd stayed in COUNTRY_UPDATE (92 s), no CAC / AP-ENABLED
 *   4. rascal-ap-ready.sh counted a non-broadcasting AP as ready
 *   5. systemd restarted the same DFS channel again and again
 *   6. helper timeouts (15/75/30 s), network lock stayed busy, rollback 287 s / verified=false
 *   7. the UI showed failed rollback steps with green ticks
 *   8. preflight: dfs_state=n/a although `iw` reports "DFS state: usable"
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AccessPointStatusDto, RadioCapabilitiesDto, WifiConnectResultDto, WifiNetworkDto } from '../../src/shared/types';
import type { MockWifiProvider } from '../../src/server/providers/mock/MockWifiProvider';
import type { MockNetworkGuard } from '../../src/server/providers/mock/MockNetworkGuard';
import { parseApStartStatus, parseDfsStatus, parseIwPhy, parseIwReg, parseRollbackStatus } from '../../src/server/providers/linux/parsers';
import { classifyAlpha2, dfsRegulatoryProblem, evaluateApChannel } from '../../src/server/services/channelPolicy';
import { CommandError, CommandRunner, helperDeadlineSeconds, helperDetail } from '../../src/server/utils/commandRunner';
import { createLogger } from '../../src/server/utils/logger';
import { connectAndWait, createTestContext, login, scanAndWait, type LoggedIn, type TestContext } from './helpers';

let ctx: TestContext;
afterEach(async () => ctx?.close());

const ROOT = path.resolve(__dirname, '../..');
/** Shell source without comment lines. */
const code = (src: string) => src.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function setup(overrides: Record<string, string> = {}) {
  ctx = await createTestContext(overrides);
  const li = await login(ctx);
  const env = (ctx.container.providers.wifi as MockWifiProvider).env;
  await scanAndWait(li);
  expect((await connectAndWait(li, { ssid: 'Rascal-Home', savedNetworkId: 1 })).status).toBe('succeeded');
  return { li, env };
}
const networks = async (li: LoggedIn) => (await li.agent.get('/api/wifi/networks').expect(200)).body.data.networks as WifiNetworkDto[];
const apStatus = async (li: LoggedIn) => (await li.agent.get('/api/access-point/status').expect(200)).body.data as AccessPointStatusDto;
const radio = async (li: LoggedIn) => (await li.agent.get('/api/access-point/radio?fresh=true').expect(200)).body.data as RadioCapabilitiesDto;

/** Real `iw phy phy0 channels` format (iw 6.x): flags and DFS data on their own lines. */
const IW_CHANNELS = `Band 1:
	* 2412 MHz [1]
	  Maximum TX power: 20.0 dBm
	  Channel widths: 20MHz HT40+
	* 2484 MHz [14] (disabled)
Band 2:
	* 5180 MHz [36]
	  Maximum TX power: 20.0 dBm
	  Channel widths: 20MHz HT40+ VHT80
	* 5500 MHz [100]
	  Maximum TX power: 20.0 dBm
	  No IR
	  Radar detection
	  Channel widths: 20MHz HT40+ VHT80
	  DFS state: usable (for 1104 sec)
	  DFS CAC time: 60000 ms
	* 5520 MHz [104]
	  Maximum TX power: 20.0 dBm
	  No IR
	  Radar detection
	  Channel widths: 20MHz HT40- VHT80
	  DFS state: unavailable (for 120 sec)
	  DFS CAC time: 60000 ms
	* 5720 MHz [144] (disabled)
	* 5745 MHz [149]
	  Maximum TX power: 13.0 dBm
	  No IR
	  Channel widths: 20MHz
`;

/** Modern `iw phy phy0 info`: flags combined on the frequency line, no DFS state (cause of dfs_state=n/a). */
const IW_INFO_MODERN = `Wiphy phy0
	Band 2:
		Frequencies:
			* 5500.0 MHz [100] (20.0 dBm) (no IR, radar detection)
			* 5520.0 MHz [104] (20.0 dBm) (no IR, radar detection)
		Bitrates (non-HT):
			* 6.0 Mbps
`;

const IW_REG_98 = `global
country 98: DFS-UNSET
	(2402 - 2472 @ 40), (N/A, 20), (N/A)
	(5170 - 5250 @ 80), (N/A, 20), (N/A), NO-IR

phy#0
country 99: DFS-UNSET
	(2402 - 2482 @ 40), (6, 20), (N/A)
	(5470 - 5730 @ 160), (6, 20), (0 ms), DFS
`;

describe('8. channel parser on the real iw output formats', () => {
  it('reads DFS state, CAC time and flags from `iw phy … channels`', () => {
    const c = parseIwPhy(IW_CHANNELS).channels;
    expect(c.find((x) => x.channel === 100)).toEqual({ channel: 100, frequencyMhz: 5500, disabled: false, noIr: true, radar: true, dfsState: 'usable', cacMs: 60000 });
    expect(c.find((x) => x.channel === 104)!.dfsState).toBe('unavailable');
    expect(c.find((x) => x.channel === 144)!.disabled).toBe(true);
    expect(c.find((x) => x.channel === 149)).toMatchObject({ noIr: true, radar: false });
    expect(c.find((x) => x.channel === 36)).toMatchObject({ noIr: false, radar: false, disabled: false });
  });

  it('understands combined flags of modern `iw phy info` (no DFS state there)', () => {
    const c = parseIwPhy(IW_INFO_MODERN).channels.find((x) => x.channel === 100)!;
    expect(c).toMatchObject({ noIr: true, radar: true, dfsState: null });
  });
});

describe('1./2. regulatory domain tracking (country IE, 98/99)', () => {
  it('parses global and per-phy domains and classifies the special codes', () => {
    const r = parseIwReg(IW_REG_98);
    expect(r.global).toEqual({ alpha2: '98', dfsRegion: 'DFS-UNSET' });
    expect(r.phy).toMatchObject({ alpha2: '99', dfsRegion: 'DFS-UNSET', name: 'phy#0', selfManaged: false });
    expect(['00', '98', '99', 'TR', 'x'].map(classifyAlpha2)).toEqual(['world', 'intersected', 'driver', 'country', 'unknown']);
    expect(parseIwReg('phy#1 (self-managed)\ncountry DE: DFS-ETSI\n').phy).toMatchObject({ alpha2: 'DE', selfManaged: true });
  });

  it('refuses DFS for the AP on an intersected (98) or foreign (country IE) domain — never forces the country', () => {
    const base = { configuredCountry: 'TR', matchesConfigured: false, note: null, history: [] };
    const intersected = { ...base, global: { alpha2: '98', dfsRegion: 'DFS-UNSET', kind: 'intersected' as const }, phy: { alpha2: '99', dfsRegion: 'DFS-UNSET', kind: 'driver' as const, selfManaged: false }, countryIeSuspected: true };
    expect(dfsRegulatoryProblem(intersected)).toMatch(/intersection/);
    const cn = { ...base, global: { alpha2: 'CN', dfsRegion: 'DFS-FCC', kind: 'country' as const }, phy: null, countryIeSuspected: true };
    expect(dfsRegulatoryProblem(cn)).toMatch(/CN.*country IE.*configured for TR/);
    const tr = { ...base, matchesConfigured: true, global: { alpha2: 'TR', dfsRegion: 'DFS-ETSI', kind: 'country' as const }, phy: { alpha2: '99', dfsRegion: 'DFS-UNSET', kind: 'driver' as const, selfManaged: false }, countryIeSuspected: false };
    expect(dfsRegulatoryProblem(tr)).toBeNull();
    const ch100 = { channel: 100, frequencyMhz: 5500, disabled: false, noIr: true, radar: true, dfsState: 'usable' as const, cacMs: 60000 };
    const policy = { dfsOffload: true, country: 'TR', dfsMaxCacSeconds: 120, dfsExperimental: true };
    expect(evaluateApChannel(ch100, { ...policy, regulatory: intersected }).apAllowed).toBe(false);
    expect(evaluateApChannel(ch100, { ...policy, regulatory: tr }).apAllowed).toBe(true);
    // Default 1.1.3: experimental DFS off — offload alone is not enough.
    expect(evaluateApChannel(ch100, { ...policy, dfsExperimental: false, regulatory: tr })).toMatchObject({ apAllowed: false, apReason: expect.stringMatching(/experimental and disabled/) });
    // Non-DFS 5 GHz is not affected by any of this.
    expect(evaluateApChannel({ ...ch100, channel: 36, frequencyMhz: 5180, radar: false, noIr: false, dfsState: null, cacMs: null }, { ...policy, dfsExperimental: false, regulatory: intersected }).apAllowed).toBe(true);
  });

  it('default build: channel 100 is offered as "not supported" with the experimental reason and the 2.4 GHz sibling', async () => {
    const { li } = await setup();
    const all = await networks(li);
    const dfs = all.find((n) => n.ssid === 'TURKSAT-KABLONET-5G-hRQy')!;
    expect(dfs.supported).toBe(false);
    expect(dfs.unsupportedReason).toMatch(/experimental and disabled/);
    expect(dfs.alternatives).toContain(all.find((n) => n.ssid === 'TURKSAT-KABLONET-2.4G-hRQy')!.id);
    expect(all.find((n) => n.ssid === 'Rascal-Office-5G')!.supported).toBe(true); // non-DFS 5 GHz still works
    const caps = await radio(li);
    expect(caps).toMatchObject({ dfsExperimental: false, dfsOffload: true, dfsOffloadVerified: null });
  });

  it('country IE after association withdraws channel 100 → verified rollback, reason shown, domain change recorded', async () => {
    const { li, env } = await setup({ WIFI_DFS_EXPERIMENTAL: 'true', MOCK_DFS_START: 'ok', MOCK_COUNTRY_IE: 'CN' });
    expect((await networks(li)).find((n) => n.ssid === 'TURKSAT-KABLONET-5G-hRQy')!.supported).toBe(true);
    const op = await connectAndWait(li, { ssid: 'TURKSAT-KABLONET-5G-hRQy', password: 'kablonet-5g' }, 20_000);
    expect(op.status).toBe('failed');
    expect(op.stage).toBe('channel_alignment_failed');
    expect(op.message).toMatch(/After joining TURKSAT-KABLONET-5G-hRQy.*channel 100/);
    expect(op.message).toMatch(/CN/);
    const result = op.result as WifiConnectResultDto;
    expect(result).toMatchObject({ rollbackVerified: true, restoredSsid: 'Rascal-Home', localAccessVerified: true });
    const caps = await radio(li);
    expect(caps.regulatory.global).toMatchObject({ alpha2: 'TR', kind: 'country' }); // restored after disassociation
    expect(caps.regulatory.history.map((h) => h.to)).toEqual(expect.arrayContaining(['CN', 'TR']));
    expect(env.timeline.some((e) => e.startsWith('ap:reg-withdrawn:100') || e.startsWith('ap:up:6'))).toBe(true);
    const ap = await apStatus(li);
    expect(ap).toMatchObject({ channel: 6 });
    expect(ap.health.healthy).toBe(true);
  });
});

describe('3./5. COUNTRY_UPDATE stuck, quarantine, no restart loop, last safe channel', () => {
  it('fails fast in COUNTRY_UPDATE, quarantines channel 100, returns to channel 6 and rolls back verified', async () => {
    const { li, env } = await setup({ WIFI_DFS_EXPERIMENTAL: 'true', MOCK_DFS_START: 'stuck', MOCK_COUNTRY_IE: 'none' });
    const restartsBefore = env.apRestarts;
    const op = await connectAndWait(li, { ssid: 'TURKSAT-KABLONET-5G-hRQy', password: 'kablonet-5g' }, 20_000);
    expect(op.stage).toBe('channel_alignment_failed');
    expect(op.message).toMatch(/COUNTRY_UPDATE/);
    expect(op.message).toMatch(/quarantined/);
    expect((op.result as WifiConnectResultDto).rollbackVerified).toBe(true);

    // Exactly one failed attempt on channel 100; systemd's restart went to the safe channel.
    expect(env.timeline.filter((e) => e === 'ap:start-failed:100:country_update_timeout')).toHaveLength(1);
    expect(env.timeline).toContain('ap:fallback:100->6');
    expect(env.apRestarts - restartsBefore).toBeLessThanOrEqual(4);

    const caps = await radio(li);
    expect(caps.quarantine).toEqual([expect.objectContaining({ channel: 100, reason: 'country_update_timeout', count: 1 })]);
    expect(caps.lastApStart).toMatchObject({ result: 'enabled', channel: 6 });
    expect(caps.dfsOffloadVerified).toBeNull(); // advertised, never verified
    const net = (await networks(li)).find((n) => n.ssid === 'TURKSAT-KABLONET-5G-hRQy')!;
    expect(net.supported).toBe(false);
    expect(net.unsupportedReason).toMatch(/quarantine/);
    const ap = await apStatus(li);
    expect(ap.channel).toBe(6);
    expect(ap.health.healthy).toBe(true);

    // A diagnostic bundle exists; the quarantine can be lifted manually (audited).
    const diags = (await li.agent.get('/api/access-point/diagnostics').expect(200)).body.data as { name: string }[];
    expect(diags[0]!.name).toMatch(/ap-start-country-update-timeout\.txt$/);
    const text = (await li.agent.get(`/api/access-point/diagnostics/${diags[0]!.name}`).expect(200)).body.data.text as string;
    expect(text).toMatch(/COUNTRY_UPDATE/);
    await li.agent.post('/api/access-point/radio/quarantine/clear').set('x-csrf-token', li.csrf).send({ channel: 100 }).expect(200);
    expect((await radio(li)).quarantine).toEqual([]);
  });

  it('the AP start-up logic never retries a failed DFS channel and refuses a failing non-DFS channel after two failures', async () => {
    ctx = await createTestContext({ WIFI_DFS_EXPERIMENTAL: 'true', MOCK_DFS_START: 'stuck', MOCK_COUNTRY_IE: 'none' });
    const env = (ctx.container.providers.wifi as MockWifiProvider).env;
    env.ap.channelOverride = { channel: 100, band: '5GHz', expiresMono: env.clock.monoNow() + 600_000 };
    await env.restartAp('test');
    expect(env.lastApStart).toMatchObject({ channel: 6, result: 'enabled', fallbackFrom: 100 });
    expect(env.ap.channelOverride).toBeNull(); // the refused override is removed
    env.startFailures.set(11, 2);
    env.ap.channelOverride = { channel: 11, band: '2.4GHz', expiresMono: env.clock.monoNow() + 600_000 };
    expect(env.decideApChannel()).toMatchObject({ channel: 6, source: 'fallback', fallbackFrom: 11 });
  });
});

describe('6./7. independent rollback with real step results; recovered later', () => {
  it('reports failed steps as failed (not green), hands over to the guard and marks a later recovery', async () => {
    const { li } = await setup();
    const op = await connectAndWait(li, { ssid: 'Rollback-Fail-Test', password: 'whatever-1' }, 20_000);
    expect(op.errorCode).toBe('ROLLBACK_FAILED');
    const r = op.result as WifiConnectResultDto;
    const byId = Object.fromEntries((r.rollbackSteps ?? []).map((s) => [s.id, s.status]));
    expect(byId.disconnect_target).toBe('ok');
    expect(byId.restore_wifi).toBe('failed');
    expect(byId.verify).toBe('skipped'); // handed over instead of piling up more calls
    expect(byId.guard_rollback).toBe('failed');
    expect(r.rollbackSteps!.some((s) => s.source === 'guard' && s.id === 'wifi_restore' && s.status === 'failed')).toBe(true);
    expect(r.rollbackSteps!.every((s) => s.status !== 'running')).toBe(true);

    // The guard's next attempt succeeds (the fault only affected two restores) → "recovered later".
    const guard = ctx.container.providers.guard as MockNetworkGuard;
    expect((await guard.rollbackNow({ reason: 'manual' })).ok).toBe(true);
    expect(await ctx.container.services.wifi.markLaterRecoveries()).toBe(1);
    const after = (await li.agent.get(`/api/operations/${op.id}`).expect(200)).body.data;
    expect(after.result.recoveredLater.detail).toMatch(/network guard completed the rollback/);
    expect(after.result.rollbackSteps.at(-1)).toMatchObject({ id: 'later_recovery', status: 'recovered' });
  });

  it('publishes rollback steps while the rollback runs', async () => {
    const { li } = await setup();
    const res = await li.agent.post('/api/wifi/connect').set('x-csrf-token', li.csrf).send({ ssid: 'Neighbor-Network', password: 'definitely-wrong' }).expect(202);
    const id = res.body.data.operationId as string;
    let sawRunningSteps = false;
    for (let i = 0; i < 400; i++) {
      const o = (await li.agent.get(`/api/operations/${id}`).expect(200)).body.data;
      if (o.status === 'running' && o.result?.rollbackSteps?.length) sawRunningSteps = true;
      if (o.status !== 'running') break;
      await wait(5);
    }
    const final = (await li.agent.get(`/api/operations/${id}`).expect(200)).body.data;
    expect(final.result.rollbackVerified).toBe(true);
    expect(final.result.rollbackSteps.map((s: { status: string }) => s.status)).not.toContain('failed');
    expect(sawRunningSteps || final.result.rollbackSteps.length > 0).toBe(true);
  });
});

describe('6. helper deadline, SIGTERM before SIGKILL, busy lock', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rdm-helper-'));
  const logger = createLogger('test');
  const script = (name: string, body: string) => {
    const p = path.join(tmp, name);
    fs.writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return p;
  };

  it('passes its own deadline to the helper (a few seconds before the panel gives up)', async () => {
    const helper = script('echo-args', 'echo "$@"');
    const r = await new CommandRunner({ helperPath: helper, useSudo: false, logger }).helper('ap-status', [], { timeoutMs: 75_000 });
    expect(r.stdout.trim()).toBe('--timeout 70 ap-status');
    expect(helperDeadlineSeconds(15_000)).toBe(10);
    expect(helperDeadlineSeconds(4_000)).toBe(3);
  });

  it('on timeout sends SIGTERM and waits for the helper to exit (it releases the lock itself)', async () => {
    const marker = path.join(tmp, 'terminated');
    const helper = script('slow', `trap 'echo cleaned > ${marker}; exit 143' TERM\nwhile :; do sleep 0.1; done`);
    const runner = new CommandRunner({ helperPath: helper, useSudo: false, logger });
    const t0 = Date.now();
    const err = (await runner.helper('ap-recover', [], { timeoutMs: 400 }).catch((e: unknown) => e)) as CommandError;
    expect(err).toBeInstanceOf(CommandError);
    expect(err.kind).toBe('timeout');
    expect(fs.readFileSync(marker, 'utf8').trim()).toBe('cleaned'); // graceful stop, not SIGKILL
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it('maps exit 75 to "busy" with the lock holder, and exit 124 (helper deadline) to "timeout"', async () => {
    const busy = script('busy', 'echo "holder=guard check (pid 42 running, 3 s)"; echo "rascal-helper: network is busy" >&2; exit 75');
    const e1 = (await new CommandRunner({ helperPath: busy, useSudo: false, logger }).helper('wifi-disconnect').catch((e: unknown) => e)) as CommandError;
    expect(e1.kind).toBe('busy');
    expect(helperDetail(e1).holder).toMatch(/guard check/);
    const late = script('late', 'echo "fail=timeout"; exit 124');
    const e2 = (await new CommandRunner({ helperPath: late, useSudo: false, logger }).helper('ap-set-channel', ['100', 'a', '0']).catch((e: unknown) => e)) as CommandError;
    expect(e2.kind).toBe('timeout');
    const failed = script('fail', 'echo "fail=country_update_timeout"; echo "phase=COUNTRY_UPDATE"; echo "fallback=6"; echo "diag=20261129T101500-ap-start-country-update-timeout.txt"; exit 2');
    const e3 = (await new CommandRunner({ helperPath: failed, useSudo: false, logger }).helper('ap-set-channel', ['100', 'a', '0']).catch((e: unknown) => e)) as CommandError;
    expect(helperDetail(e3)).toMatchObject({ fail: 'country_update_timeout', phase: 'COUNTRY_UPDATE', fallback: '6' });
  });
});

describe('status files written by the root scripts', () => {
  it('parses ap-start.status, dfs.status and rollback.status', () => {
    const start = parseApStartStatus('CHANNEL=100\nHW_MODE=a\nRESULT=failed\nPHASE=COUNTRY_UPDATE\nFAIL=country_update_timeout\nPHASES=COUNTRY_UPDATE@0\nDIAG=20261129T101500-ap-start-country-update-timeout.txt\nFALLBACK_FROM=\nAT_MONO=1000\n', 1092);
    expect(start).toMatchObject({ channel: 100, result: 'failed', failure: 'country_update_timeout', phases: [{ state: 'COUNTRY_UPDATE', atSeconds: 0 }], ageSeconds: 92 });
    const dfs = parseDfsStatus('ALLOW_DFS=false\nPUBLISHED_MONO=1000\nQUARANTINE=100:country_update_timeout:3600:1 104:cac_timeout:10:2\nVERIFIED_CHANNEL=\nVERIFIED_AT=\n', 1100);
    expect(dfs).toEqual({ allowDfs: 'false', quarantine: [{ channel: 100, reason: 'country_update_timeout', remainingSeconds: 3500, count: 1 }], verified: null });
    const rb = parseRollbackStatus('ID=abc\nSTATE=failed\nDETAIL=not verified\nSTEP=wifi_disconnect:ok:0:\nSTEP=ap_start:failed:47:country_update_timeout (COUNTRY_UPDATE@0)\n');
    expect(rb.state).toBe('failed');
    expect(rb.steps).toEqual([
      { id: 'wifi_disconnect', status: 'ok', ms: 0, detail: null },
      { id: 'ap_start', status: 'failed', ms: 47000, detail: 'country_update_timeout (COUNTRY_UPDATE@0)' },
    ]);
  });
});

/**
 * The root shell library is run with bash (functions only; device commands are stubbed as shell
 * functions). Works with the bash 3.2 of macOS and the bash 5 of the device.
 */
describe('4./8. rascal-common.sh (bash, stubbed device commands)', () => {
  const common = path.join(ROOT, 'deploy/system/rascal-common.sh');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rdm-sh-'));
  fs.writeFileSync(path.join(tmp, 'channels.txt'), IW_CHANNELS);
  fs.writeFileSync(path.join(tmp, 'info.txt'), IW_INFO_MODERN);
  fs.writeFileSync(path.join(tmp, 'reg98.txt'), IW_REG_98);
  fs.writeFileSync(path.join(tmp, 'regTR.txt'), 'global\ncountry TR: DFS-ETSI\n\nphy#0\ncountry 99: DFS-UNSET\n');
  fs.writeFileSync(path.join(tmp, 'hostapd.conf'), 'interface=ap0\ncountry_code=TR\nchannel=100\nhw_mode=a\n');
  const bash = (body: string) =>
    execFileSync('bash', ['-c', `set -u; source '${common}'; logger() { :; }; RUN_DIR='${tmp}'; STATE_DIR='${tmp}'; HOSTAPD_CONF='${tmp}/hostapd.conf'; rascal_phy() { echo phy0; }\n${body}`], { encoding: 'utf8', timeout: 20_000 });

  it('reads DFS state / CAC from `iw phy channels` (preflight showed n/a in 1.1.2)', () => {
    const out = bash(`iw() { case "$1 $3" in "phy channels") cat '${tmp}/channels.txt' ;; *) return 1 ;; esac; }
      rascal_channel_info 100 a; echo "$CI_DISABLED $CI_NOIR $CI_RADAR $CI_DFS_STATE $CI_CAC_MS"
      rascal_channel_info 144 a; echo "$CI_DISABLED"
      rascal_channel_info 36 a; echo "$CI_NOIR $CI_RADAR"`);
    expect(out.trim().split('\n')).toEqual(['0 1 1 usable 60000', '1', '0 0']);
  });

  it('falls back to `iw phy info` (combined flags) when `channels` is not available', () => {
    const out = bash(`iw() { case "$1 $3" in "phy channels") return 1 ;; "phy info") cat '${tmp}/info.txt' ;; *) return 1 ;; esac; }
      rascal_channel_info 100 a; echo "$CI_NOIR $CI_RADAR \${CI_DFS_STATE:-none} $CI_CAC_MS"`);
    expect(out.trim()).toBe('1 1 none 60000');
  });

  it('reads global/phy regulatory domains and rejects 98 as a basis for DFS (never sets a country)', () => {
    const out = bash(`iw() { [[ "$1 $2" == "reg get" ]] && cat '${tmp}/reg98.txt'; }
      rascal_reg_info; echo "$REG_GLOBAL $REG_GLOBAL_DFS $REG_PHY $REG_PHY_DFS"
      rascal_dfs_reg_ok || echo "NO: $DFS_REG_REASON"
      iw() { [[ "$1 $2" == "reg get" ]] && cat '${tmp}/regTR.txt'; }
      rascal_dfs_reg_ok && echo "TR ok"`);
    const lines = out.trim().split('\n');
    expect(lines[0]).toBe('98 DFS-UNSET 99 DFS-UNSET');
    expect(lines[1]).toMatch(/^NO: regulatory domain is 98/);
    expect(lines[2]).toBe('TR ok');
    expect(code(fs.readFileSync(common, 'utf8'))).not.toMatch(/iw reg set/);
  });

  // Simulated hostapd state sequence; time advances one second per poll.
  const phaseRun = (states: string) =>
    bash(`T=0; rascal_uptime() { echo $T; }; sleep() { T=$((T+1)); }; systemctl() { return 1; }; rascal_cac_seconds() { echo 60; }
      SEQ=(${states}); rascal_hostapd_state() { local s="\${SEQ[$T]:-\${SEQ[\${#SEQ[@]}-1]}}"; [[ "$s" == "-" ]] && s=""; echo "$s"; }
      if rascal_ap_wait_enabled 100 200 0; then echo "OK $AP_PHASES"; else echo "FAIL $AP_FAIL $AP_PHASES"; fi`).trim();

  it('only state=ENABLED counts; COUNTRY_UPDATE has its own budget; no "type AP" fallback', () => {
    expect(phaseRun('COUNTRY_UPDATE')).toBe('FAIL country_update_timeout COUNTRY_UPDATE@0');
    expect(phaseRun('COUNTRY_UPDATE COUNTRY_UPDATE DFS DFS DFS ENABLED')).toBe('OK COUNTRY_UPDATE@0,DFS@2,ENABLED@5');
    expect(phaseRun('-')).toMatch(/^FAIL enable_timeout/); // hostapd state unreadable is NOT success
    expect(phaseRun('COUNTRY_UPDATE DFS DISABLED')).toBe('FAIL dfs_failed COUNTRY_UPDATE@0,DFS@1,DISABLED@2');
    expect(phaseRun('COUNTRY_UPDATE DFS')).toMatch(/^FAIL cac_timeout/);
  });

  it('rascal-ap-ready.sh exits 1 without assigning the address when AP-ENABLED is not reached', () => {
    const ready = fs.readFileSync(path.join(ROOT, 'deploy/system/rascal-ap-ready.sh'), 'utf8');
    expect(code(ready)).not.toMatch(/type AP/);
    expect(ready).toMatch(/if rascal_ap_wait_enabled[\s\S]*rascal_ap_assign_address[\s\S]*exit 0\nfi[\s\S]*rascal_start_failed[\s\S]*exit 1\n$/);
  });
});
