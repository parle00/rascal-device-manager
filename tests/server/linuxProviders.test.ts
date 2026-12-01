/**
 * Linux providers against a simulated wpa_supplicant / networkd / hostapd.
 * No process is ever started: the CommandRunner is replaced by FakeDevice.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/server/config/env';
import { LinuxWifiProvider } from '../../src/server/providers/linux/LinuxWifiProvider';
import { LinuxAccessPointProvider } from '../../src/server/providers/linux/LinuxAccessPointProvider';
import type { CommandResult, HelperSubcommand, ICommandRunner, RunOptions } from '../../src/server/utils/commandRunner';
import { deriveWpaPsk } from '../../src/server/utils/crypto';
import { createLogger } from '../../src/server/utils/logger';
import type { WifiSnapshot } from '../../src/server/providers/interfaces';

interface Net {
  id: number;
  ssid: string;
  keyMgmt: string;
  secret: string;
  priority: number;
  disabled: boolean;
  tempDisabled: boolean;
}

interface Bss {
  ssid: string;
  bssid: string;
  freq: number;
  psk: string;
  dhcp: boolean;
}

const ok = (stdout = 'OK'): CommandResult => ({ stdout: `${stdout}\n`, stderr: '', exitCode: 0 });

class FakeDevice implements ICommandRunner {
  networks: Net[] = [];
  file: Net[] = [];
  backups = new Map<string, Net[]>();
  nextId = 0;
  current: number | null = null;
  state = 'DISCONNECTED';
  ip: string | null = null;
  pending: { id: number; step: number } | null = null;
  calls: string[] = [];
  flushBroken = false;
  /** DHCP server that hands out the same address again (common for the same MAC). */
  fixedIp: string | null = null;
  /** Extra status polls spent in 4WAY_HANDSHAKE (simulates a slow WPA handshake). */
  extraAuthPolls = 0;
  /** Real wpa_supplicant passes through a short AUTHENTICATING (802.11 open auth) before ASSOCIATING. */
  openAuthStep = false;
  air: Bss[] = [];

  helper(sub: HelperSubcommand, args: readonly string[] = [], options: RunOptions = {}): Promise<CommandResult> {
    this.calls.push([sub, ...args].join(' '));
    return Promise.resolve(this.handle(sub, [...args], options.input ?? ''));
  }

  /** Whether the service user may talk to the wpa_supplicant control socket directly. */
  directSocket = true;
  directCalls = 0;

  run(binary: string, args: readonly string[]): Promise<CommandResult> {
    if (binary === '/usr/sbin/wpa_cli') {
      if (!this.directSocket) return Promise.resolve({ stdout: "Failed to connect to non-global ctrl_ifname: wlan0  error: Permission denied\n", stderr: '', exitCode: 255 });
      this.directCalls++;
      const i = args.indexOf('-i');
      const [cmd, ...rest] = args.slice(i + 2);
      const sub = cmd === 'status' ? 'wifi-status' : cmd === 'list_networks' ? 'wifi-list-networks' : cmd === 'scan_results' ? 'wifi-scan-results' : cmd === 'get_network' ? 'wifi-get-network' : null;
      if (!sub) return Promise.resolve({ stdout: 'UNKNOWN COMMAND\n', stderr: '', exitCode: 1 });
      return Promise.resolve(this.handle(sub as HelperSubcommand, rest, ''));
    }
    const cmd = [binary, ...args].join(' ');
    if (cmd.includes('ip -j addr show dev wlan0')) {
      return Promise.resolve(ok(JSON.stringify([{ address: 'dc:a6:32:00:00:01', addr_info: this.ip ? [{ family: 'inet', local: this.ip, prefixlen: 24 }] : [] }])));
    }
    const cur = this.currentBss();
    if (cmd.includes('iw dev wlan0 info')) return Promise.resolve(ok(cur && this.state === 'COMPLETED' ? `Interface wlan0\n\ttype managed\n\tchannel ${(cur.freq - 2407) / 5} (${cur.freq} MHz), width: 20 MHz` : 'Interface wlan0\n\ttype managed'));
    if (cmd.includes('iw dev wlan0 link')) return Promise.resolve(ok(cur && this.state === 'COMPLETED' ? `Connected to ${cur.bssid} (on wlan0)\n\tSSID: ${cur.ssid}\n\tfreq: ${cur.freq}\n\tsignal: -50 dBm` : 'Not connected.'));
    return Promise.resolve(ok(''));
  }

  private currentBss(): Bss | undefined {
    const net = this.networks.find((n) => n.id === this.current);
    return net ? this.air.find((b) => b.ssid === net.ssid) : undefined;
  }

  private advance(): void {
    if (!this.pending) return;
    const net = this.networks.find((n) => n.id === this.pending!.id)!;
    const bss = this.air.find((b) => b.ssid === net.ssid);
    this.pending.step++;
    if (this.openAuthStep && this.pending.step === 1) {
      this.state = 'AUTHENTICATING';
      return;
    }
    const step = this.openAuthStep ? this.pending.step - 1 : this.pending.step;
    if (!bss) {
      this.state = 'SCANNING';
      return;
    }
    const authDone = 3 + this.extraAuthPolls;
    if (step === 1) this.state = 'ASSOCIATING';
    else if (step >= 2 && step < authDone) this.state = '4WAY_HANDSHAKE';
    else if (step === authDone) {
      if (net.keyMgmt === 'NONE' || net.secret === bss.psk) {
        this.state = 'COMPLETED';
        this.current = net.id;
      } else {
        this.state = 'DISCONNECTED';
        net.tempDisabled = true;
      }
      this.pending = null;
    }
  }

  private handle(sub: HelperSubcommand, a: string[], input: string): CommandResult {
    switch (sub) {
      case 'wifi-status': {
        this.advance();
        const cur = this.currentBss();
        return ok([`wpa_state=${this.state}`, ...(this.state === 'COMPLETED' && cur ? [`ssid=${cur.ssid}`, `bssid=${cur.bssid}`, `freq=${cur.freq}`, 'key_mgmt=WPA2-PSK'] : [])].join('\n'));
      }
      case 'wifi-list-networks':
        return ok(['network id / ssid / bssid / flags', ...this.networks.map((n) => `${n.id}\t${n.ssid}\tany\t${n.id === this.current && this.state === 'COMPLETED' ? '[CURRENT]' : ''}${n.disabled ? '[DISABLED]' : ''}${n.tempDisabled ? '[TEMP-DISABLED]' : ''}`)].join('\n'));
      case 'wifi-get-network': {
        const n = this.networks.find((x) => x.id === Number(a[0]))!;
        if (a[1] === 'priority') return ok(String(n.priority));
        if (a[1] === 'scan_ssid') return ok('0');
        throw new Error(`field ${a[1]} not allowed`);
      }
      case 'wifi-backup-config': {
        const id = `20261129T12000${this.backups.size}`;
        this.backups.set(id, structuredClone(this.file));
        return ok(id);
      }
      case 'wifi-restore-config':
        this.file = structuredClone(this.backups.get(a[0]!)!);
        return this.handle('wifi-reconfigure', [], '');
      case 'wifi-reconfigure':
        this.networks = structuredClone(this.file);
        this.current = null;
        this.state = 'DISCONNECTED';
        return ok();
      case 'wifi-disconnect':
        this.current = null;
        this.pending = null;
        this.state = 'DISCONNECTED'; // the old address stays until flushed (as on a real device)
        return ok();
      case 'wifi-flush-addr':
        if (!this.flushBroken) this.ip = null;
        return ok();
      case 'wifi-configure-network': {
        const ssid = Buffer.from(a[0]!, 'hex').toString('utf8');
        const id = this.nextId++;
        this.networks.push({ id, ssid, keyMgmt: a[1]!, secret: input, priority: Number(a[3]), disabled: false, tempDisabled: false });
        return ok(String(id));
      }
      case 'wifi-select-network': {
        const id = Number(a[0]);
        for (const n of this.networks) n.disabled = n.id !== id;
        this.networks.find((n) => n.id === id)!.tempDisabled = false;
        this.current = null;
        this.pending = { id, step: 0 };
        return ok();
      }
      case 'wifi-enable-network':
        for (const n of this.networks) if (a[0] === 'all' || n.id === Number(a[0])) n.disabled = false;
        return ok();
      case 'wifi-disable-network':
        this.networks.find((n) => n.id === Number(a[0]))!.disabled = true;
        return ok();
      case 'wifi-remove-network':
        this.networks = this.networks.filter((n) => n.id !== Number(a[0]));
        return ok();
      case 'wifi-set-priority':
        this.networks.find((n) => n.id === Number(a[0]))!.priority = Number(a[1]);
        return ok();
      case 'wifi-save-config':
        this.file = structuredClone(this.networks);
        return ok();
      case 'wifi-dhcp-renew': {
        const bss = this.currentBss();
        if (bss?.dhcp && this.state === 'COMPLETED') this.ip = this.fixedIp ?? `10.${bss.freq % 250}.0.${this.calls.length % 200}`;
        return ok();
      }
      case 'wifi-reconnect':
        return ok();
      case 'wifi-scan-results':
        return ok(['bssid / frequency / signal level / flags / ssid', ...this.air.map((b) => `${b.bssid}\t${b.freq}\t-50\t[WPA2-PSK-CCMP][ESS]\t${b.ssid}`)].join('\n'));
      default:
        return ok();
    }
  }
}

const config = loadConfig({}, { DEVICE_MODE: 'linux', LINUX_ALLOW_SYSTEM_CHANGES: 'true', WIFI_CONNECT_TIMEOUT_SECONDS: '10', DATABASE_FILE: ':memory:' });
const logger = createLogger('test');
const signal = new AbortController().signal;
const budgets = { associationMs: 300, authenticationMs: 300, dhcpMs: 40 };

describe('LinuxWifiProvider with a simulated wpa_supplicant', () => {
  let dev: FakeDevice;
  let wifi: LinuxWifiProvider;
  let homePsk: string;

  beforeEach(async () => {
    homePsk = await deriveWpaPsk('home-password', 'Home');
    dev = new FakeDevice();
    dev.air = [
      { ssid: 'Home', bssid: 'aa:00:00:00:00:01', freq: 2437, psk: homePsk, dhcp: true },
      { ssid: 'Office', bssid: 'aa:00:00:00:00:02', freq: 2412, psk: await deriveWpaPsk('office-password', 'Office'), dhcp: true },
      { ssid: 'NoDhcp', bssid: 'aa:00:00:00:00:03', freq: 2462, psk: await deriveWpaPsk('nodhcp-password', 'NoDhcp'), dhcp: false },
    ];
    // Persistent config: Home (enabled, prio 5), Office (disabled, prio 2). Connected to Home.
    dev.networks = [
      { id: 0, ssid: 'Home', keyMgmt: 'WPA-PSK', secret: homePsk, priority: 5, disabled: false, tempDisabled: false },
      { id: 1, ssid: 'Office', keyMgmt: 'WPA-PSK', secret: 'x', priority: 2, disabled: true, tempDisabled: false },
    ];
    dev.file = structuredClone(dev.networks);
    dev.nextId = 2;
    dev.current = 0;
    dev.state = 'COMPLETED';
    dev.ip = '10.187.0.50';
    wifi = new LinuxWifiProvider(dev, config, logger, { pollMs: 1, scanWaitMs: 1 });
  });

  const connect = async (ssid: string, psk: string) =>
    wifi.connect({ ssid, security: 'wpa2-psk', hidden: false, credential: { kind: 'psk', pskHex: psk }, priority: 9, budgets, signal }, () => undefined);

  it('snapshot captures priorities, enabled flags and a config backup', async () => {
    const snap = await wifi.snapshot();
    expect(snap).toMatchObject({ wasConnected: true, ssid: 'Home', ipAddress: '10.187.0.50', configBackupId: '20261129T120000' });
    expect(snap.networks).toEqual([
      { ssid: 'Home', priority: 5, enabled: true, hidden: false },
      { ssid: 'Office', priority: 2, enabled: false, hidden: false },
    ]);
  });

  it('does not remove the saved network before authentication, and restores everything on failure', async () => {
    const snap = await wifi.snapshot();
    await wifi.suspend();
    expect(dev.ip).toBeNull(); // stale address flushed

    const res = await connect('Home', await deriveWpaPsk('WRONG-password', 'Home'));
    expect(res).toMatchObject({ ok: false, reason: 'incorrect_password' });
    expect(dev.calls.some((c) => c.startsWith('wifi-remove-network'))).toBe(false);
    expect(dev.networks.find((n) => n.id === 0)?.secret).toBe(homePsk); // original entry untouched
    expect(dev.calls.some((c) => c === 'wifi-save-config')).toBe(false);

    await wifi.abort();
    await wifi.restore(snap);
    // Restored from the backup: same entries, priorities and flags as before.
    expect(dev.networks.map((n) => ({ ssid: n.ssid, priority: n.priority, disabled: n.disabled }))).toEqual([
      { ssid: 'Home', priority: 5, disabled: false },
      { ssid: 'Office', priority: 2, disabled: true },
    ]);
    dev.ip = null;
    const verify = await wifi.verifyRestored(snap, 'Home', 1000);
    expect(verify.ok).toBe(true);
    expect(dev.state).toBe('COMPLETED');
  });

  it('replaces the old entry only on commit and restores the other networks\' flags', async () => {
    const snap = await wifi.snapshot();
    await wifi.suspend();
    const newPsk = await deriveWpaPsk('home-password', 'Home');
    const res = await connect('Home', newPsk);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // Both entries exist until commit.
    expect(dev.networks.filter((n) => n.ssid === 'Home')).toHaveLength(2);
    expect(res.link.ipAddress).toBeTruthy();

    await wifi.commit(res.session, { priority: 9, autoConnect: true, persist: true }, snap);
    expect(dev.networks.filter((n) => n.ssid === 'Home')).toHaveLength(1);
    expect(dev.networks.find((n) => n.ssid === 'Home')).toMatchObject({ id: 2, priority: 9, disabled: false });
    expect(dev.networks.find((n) => n.ssid === 'Office')?.disabled).toBe(true); // was disabled before
    const removeIdx = dev.calls.findIndex((c) => c === 'wifi-remove-network 0');
    const saveIdx = dev.calls.lastIndexOf('wifi-save-config');
    expect(removeIdx).toBeGreaterThan(dev.calls.findIndex((c) => c.startsWith('wifi-select-network 2')));
    expect(saveIdx).toBeGreaterThan(removeIdx);
    expect(dev.file.map((n) => n.ssid).sort()).toEqual(['Home', 'Office']);
  });

  it('never accepts a stale address as a new DHCP lease', async () => {
    await wifi.snapshot();
    dev.flushBroken = true; // flush silently fails: the old 10.187.0.50 stays on wlan0
    await wifi.suspend();
    expect(dev.ip).toBe('10.187.0.50');
    const res = await connect('NoDhcp', await deriveWpaPsk('nodhcp-password', 'NoDhcp'));
    expect(res).toMatchObject({ ok: false, reason: 'connection_failed' });
  });

  it('accepts the same address again when it was really released and re-leased', async () => {
    await wifi.snapshot();
    dev.fixedIp = '10.187.0.50';
    await wifi.suspend();
    const res = await connect('Home', homePsk);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.link.ipAddress).toBe('10.187.0.50');
  });

  it('a slow handshake inside its own budget is followed by a successful DHCP phase', async () => {
    await wifi.snapshot();
    await wifi.suspend();
    dev.extraAuthPolls = 40; // long 4WAY_HANDSHAKE (like the 43 s seen on the device, scaled)
    const res = await wifi.connect(
      { ssid: 'Home', security: 'wpa2-psk', hidden: false, credential: { kind: 'psk', pskHex: homePsk }, priority: 9, budgets: { associationMs: 300, authenticationMs: 2000, dhcpMs: 300 }, signal },
      () => undefined,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.timings).toMatchObject({ handshakeAttempts: 1 });
    expect(res.timings!.authenticationMs).toBeGreaterThan(res.timings!.associationMs ?? 0);
    expect(res.timings!.dhcpMs).not.toBeNull();
    expect(res.timings!.states.some((s) => s.startsWith('4WAY_HANDSHAKE@'))).toBe(true);
  });

  it('does not count the 802.11 open-system AUTHENTICATING step of WPA2 as a WPA authentication', async () => {
    await wifi.suspend();
    dev.openAuthStep = true;
    const res = await connect('Home', homePsk);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.timings!.handshakeAttempts).toBe(1);
      expect(res.timings!.states[0]).toMatch(/^AUTHENTICATING@/);
    }
  });

  it('reports the authentication phase when the handshake exceeds its budget', async () => {
    await wifi.suspend();
    dev.extraAuthPolls = 100_000;
    const res = await wifi.connect(
      { ssid: 'Home', security: 'wpa2-psk', hidden: false, credential: { kind: 'psk', pskHex: homePsk }, priority: 9, budgets: { associationMs: 300, authenticationMs: 25, dhcpMs: 300 }, signal },
      () => undefined,
    );
    expect(res).toMatchObject({ ok: false, reason: 'timeout', phase: 'authentication' });
    if (!res.ok) expect(res.message).toMatch(/Authentication did not complete/);
  });

  it('reports network unavailable for SSIDs that are not in the air', async () => {
    await wifi.suspend();
    const res = await connect('Ghost', 'a'.repeat(64));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(['network_unavailable', 'timeout']).toContain(res.reason);
  });

  it('verifyRestored fails when a temporary entry is left behind', async () => {
    const snap: WifiSnapshot = await wifi.snapshot();
    await wifi.suspend();
    await connect('Home', 'b'.repeat(64));
    const verify = await wifi.verifyRestored(snap, 'Home', 10);
    expect(verify.ok).toBe(false);
    expect(verify.detail).toMatch(/temporary entry/);
  });
});

describe('LinuxAccessPointProvider health', () => {
  const runner = (out: Record<string, CommandResult>): ICommandRunner => ({
    run: (bin, args) => Promise.resolve(out[[bin, ...args].join(' ')] ?? ok('')),
    helper: (sub) => Promise.resolve(out[sub] ?? ok('')),
  });
  const base = {
    '/usr/bin/systemctl is-active rascal-ap.service': ok('active'),
    '/usr/bin/systemctl is-active rascal-dhcp.service': ok('active'),
    'ap-status': ok('state=ENABLED\nchannel=6\nfreq=2437\nnum_sta[0]=2'),
    '/usr/sbin/iw dev ap0 info': ok('Interface ap0\n\ttype AP\n\tchannel 1 (2412 MHz), width: 20 MHz'),
    '/usr/bin/ip -j addr show dev ap0': ok(JSON.stringify([{ address: 'dc:a6:32:00:00:02', addr_info: [{ family: 'inet', local: '192.168.50.1', prefixlen: 24 }] }])),
  };

  it('uses the physical channel from iw when hostapd reports a different one', async () => {
    const ap = new LinuxAccessPointProvider(runner(base), config, logger);
    const h = await ap.getHealth();
    expect(h).toMatchObject({ healthy: true, hostapdChannel: 6, radioChannel: 1 });
    expect((await ap.getStatus()).channel).toBe(1);
  });

  it('is unhealthy when the AP address or DHCP is missing even though the service is active', async () => {
    const ap = new LinuxAccessPointProvider(
      runner({ ...base, '/usr/bin/ip -j addr show dev ap0': ok(JSON.stringify([{ addr_info: [] }])), '/usr/bin/systemctl is-active rascal-dhcp.service': ok('failed') }),
      config,
      logger,
    );
    const h = await ap.getHealth();
    expect(h.serviceActive).toBe(true);
    expect(h.healthy).toBe(false);
    expect(h.issues.join(' ')).toMatch(/192\.168\.50\.1\/24/);
    expect(h.issues.join(' ')).toMatch(/rascal-dhcp\.service is failed/);
    expect((await ap.getStatus()).state).toBe('degraded');
  });
});

describe('1.1.2 read path: direct status reads, coalescing, DFS-aware health', () => {
  it('falls back to the helper when the wpa_supplicant control socket is not accessible', async () => {
    const homePsk = await deriveWpaPsk('home-password', 'Home');
    const dev = new FakeDevice();
    dev.air = [{ ssid: 'Home', bssid: 'aa:00:00:00:00:01', freq: 2437, psk: homePsk, dhcp: true }];
    dev.networks = [{ id: 0, ssid: 'Home', keyMgmt: 'WPA-PSK', secret: homePsk, priority: 5, disabled: false, tempDisabled: false }];
    dev.file = structuredClone(dev.networks);
    dev.current = 0;
    dev.state = 'COMPLETED';
    dev.ip = '10.0.0.5';
    dev.directSocket = false;
    const wifi = new LinuxWifiProvider(dev, config, logger, { pollMs: 1, scanWaitMs: 1 });
    const link = await wifi.getLink();
    expect(link).toMatchObject({ state: 'connected', ssid: 'Home' });
    expect(dev.calls.some((c) => c === 'wifi-status')).toBe(true);

    dev.directSocket = true;
    const direct = new LinuxWifiProvider(dev, config, logger, { pollMs: 1, scanWaitMs: 1 });
    dev.calls.length = 0;
    await Promise.all([direct.getLink(), direct.getLink(), direct.getLink()]);
    expect(dev.calls.filter((c) => c === 'wifi-status')).toHaveLength(0); // no sudo for status polls
    expect(dev.directCalls).toBe(1); // three concurrent polls → one wpa_cli call
  });

  it('coalesces concurrent AP status/health reads into one hostapd_cli call', async () => {
    let hostapdCalls = 0;
    const out: Record<string, CommandResult> = {
      '/usr/bin/systemctl is-active rascal-ap.service': ok('active'),
      '/usr/bin/systemctl is-active rascal-dhcp.service': ok('active'),
      '/usr/sbin/iw dev ap0 info': ok('Interface ap0\n\ttype AP\n\tchannel 6 (2437 MHz)'),
      '/usr/bin/ip -j addr show dev ap0': ok(JSON.stringify([{ addr_info: [{ family: 'inet', local: '192.168.50.1', prefixlen: 24 }] }])),
    };
    const runner: ICommandRunner = {
      run: (bin, args) => {
        if (bin === '/usr/sbin/hostapd_cli') {
          hostapdCalls++;
          return new Promise((r) => setTimeout(() => r(ok('state=ENABLED\nchannel=6\nfreq=2437')), 10));
        }
        return Promise.resolve(out[[bin, ...args].join(' ')] ?? ok(''));
      },
      helper: () => Promise.resolve(ok('')),
    };
    const ap = new LinuxAccessPointProvider(runner, config, logger);
    await Promise.all([ap.getHealth(), ap.getStatus(), ap.getHealth()]);
    expect(hostapdCalls).toBe(1);
  });

  it('does not count a running DFS channel availability check as broadcasting', async () => {
    const runner: ICommandRunner = {
      run: (bin, args) => {
        const key = [bin, ...args].join(' ');
        if (bin === '/usr/sbin/hostapd_cli') return Promise.resolve(ok('state=DFS\nchannel=100\nfreq=5500'));
        if (key.includes('is-active')) return Promise.resolve(ok('active'));
        if (key === '/usr/sbin/iw dev ap0 info') return Promise.resolve(ok('Interface ap0\n\ttype AP\n\tchannel 100 (5500 MHz)')); // iw alone would look "up"
        if (key === '/usr/bin/ip -j addr show dev ap0') return Promise.resolve(ok(JSON.stringify([{ addr_info: [{ family: 'inet', local: '192.168.50.1', prefixlen: 24 }] }])));
        return Promise.resolve(ok(''));
      },
      helper: () => Promise.resolve(ok('')),
    };
    const h = await new LinuxAccessPointProvider(runner, config, logger).getHealth();
    expect(h).toMatchObject({ broadcasting: false, healthy: false, state: 'recovering' });
    expect(h.issues.join()).toMatch(/channel availability check in progress on channel 100/);
  });
});
