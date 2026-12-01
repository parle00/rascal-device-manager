/**
 * 1.1.4 — access point network 192.168.1.1/24 → 192.168.50.1/24 from ONE central configuration
 * (/etc/rascal-device-manager/ap-network.conf), safe migration of existing devices, no way back to
 * the old subnet through old rollback records, and uplink/AP subnet conflict detection.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AccessPointConfigDto, WifiConnectResultDto, WifiStatusDto } from '../../src/shared/types';
import { DEFAULT_AP_NETWORK, cidrOf, subnetsOverlap } from '../../src/shared/network';
import { loadConfig, resolveApNetwork } from '../../src/server/config/env';
import { MockEnvironment, MOCK_NETWORKS } from '../../src/server/providers/mock/MockEnvironment';
import type { MockWifiProvider } from '../../src/server/providers/mock/MockWifiProvider';
import type { MockAccessPointProvider } from '../../src/server/providers/mock/MockAccessPointProvider';
import { parseIpAddrJson } from '../../src/server/providers/linux/parsers';
import { Clock } from '../../src/server/utils/clock';
import { connectAndWait, createTestContext, login, scanAndWait, type TestContext } from './helpers';

let ctx: TestContext | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

describe('central AP network configuration', () => {
  it('defaults to 192.168.50.1/24 with DHCP .10–.200', () => {
    expect(DEFAULT_AP_NETWORK).toEqual({ address: '192.168.50.1', prefixLength: 24, dhcpStart: '192.168.50.10', dhcpEnd: '192.168.50.200' });
    expect(resolveApNetwork({}, null)).toMatchObject({ address: '192.168.50.1', prefixLength: 24, dhcpStart: '192.168.50.10', dhcpEnd: '192.168.50.200', source: 'default' });
  });

  it('ap-network.conf wins over the environment; the DHCP range follows the address', () => {
    const file = '# comment\nAP_ADDRESS=10.77.3.1/24\n';
    expect(resolveApNetwork({ AP_ADDRESS: '192.168.1.1/24' }, file)).toMatchObject({ address: '10.77.3.1', dhcpStart: '10.77.3.10', dhcpEnd: '10.77.3.200', source: 'file' });
    expect(resolveApNetwork({ AP_ADDRESS: '192.168.1.1/24' }, null)).toMatchObject({ address: '192.168.1.1', source: 'env' });
    expect(() => resolveApNetwork({}, 'AP_ADDRESS=192.168.50.1/24\nAP_DHCP_START=192.168.1.10\n')).toThrow(/not inside the AP network/);
  });

  it('HOST=ap and ALLOWED_CLIENT_CIDRS=ap resolve to the AP address / subnet (nothing repeated in rascal.env)', () => {
    const c = loadConfig({ HOST: 'ap', ALLOWED_CLIENT_CIDRS: 'ap,10.0.0.0/8', DATA_DIR: os.tmpdir() } as NodeJS.ProcessEnv);
    expect(c.host).toBe('192.168.50.1');
    expect(c.security.allowedClientCidrs).toEqual(['192.168.50.0/24', '10.0.0.0/8']);
    expect(c.network).toMatchObject({ apAddress: '192.168.50.1', apCidr: '192.168.50.0/24', apDhcpStart: '192.168.50.10', apDhcpEnd: '192.168.50.200' });
  });

  it('Linux mode reads the central file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdm-apnet-'));
    const file = path.join(dir, 'ap-network.conf');
    fs.writeFileSync(file, 'AP_ADDRESS=192.168.1.1/24\nAP_DHCP_START=192.168.1.10\nAP_DHCP_END=192.168.1.200\n');
    const c = loadConfig({ DEVICE_MODE: 'linux', AP_NETWORK_FILE: file, HOST: 'ap', DATA_DIR: dir } as NodeJS.ProcessEnv);
    expect(c.host).toBe('192.168.1.1'); // a not yet migrated device keeps working on its old network
    expect(c.network.apNetworkSource).toBe('file');
  });

  it('no default in the code base still points at the old subnet', () => {
    const root = path.resolve(__dirname, '../..');
    const files = ['src/server/config/env.ts', 'src/server/providers/linux/LinuxAccessPointProvider.ts', 'scripts/install.sh', 'deploy/helper/helper.conf.example', 'deploy/system/ap-network.conf.example'];
    for (const f of files) {
      const code = fs.readFileSync(path.join(root, f), 'utf8').split('\n').filter((l) => !/^\s*(#|\/\/|\*)/.test(l)).join('\n');
      expect(code, f).not.toMatch(/192\.168\.1\.(1|10|200)\b/);
    }
    const common = fs.readFileSync(path.join(root, 'deploy/system/rascal-common.sh'), 'utf8');
    expect(common).toMatch(/^AP_ADDRESS=192\.168\.50\.1\/24$/m);
  });
});

describe('mock device on the new network', () => {
  const settingsStore = () => {
    const m = new Map<string, unknown>();
    return { get: <T>(k: string) => (m.has(k) ? (m.get(k) as T) : null), set: (k: string, v: unknown) => void m.set(k, v), delete: (k: string) => void m.delete(k), m };
  };

  it('serves the AP config with 192.168.50.1 and the DHCP range of the central network', async () => {
    ctx = await createTestContext();
    const li = await login(ctx);
    const cfg = (await li.agent.get('/api/access-point/config').expect(200)).body.data as AccessPointConfigDto;
    expect(cfg).toMatchObject({ ipAddress: '192.168.50.1', subnetMask: '255.255.255.0', dhcpStart: '192.168.50.10', dhcpEnd: '192.168.50.200' });
  });

  it('migrates a stored pre-1.1.4 AP config (192.168.1.1) and keeps SSID, password and channel', () => {
    const s = settingsStore();
    s.set('mock.ap.config', { ssid: 'My-Rascal', security: 'wpa2-psk', passphrase: 'keep-me-123', ipAddress: '192.168.1.1', subnetMask: '255.255.255.0', dhcpStart: '192.168.1.10', dhcpEnd: '192.168.1.200', channel: 11, band: '2.4GHz', countryCode: 'TR' });
    const env = new MockEnvironment(1, s as never, new Clock(), {});
    expect(env.ap.config).toMatchObject({ ssid: 'My-Rascal', passphrase: 'keep-me-123', channel: 11, ipAddress: '192.168.50.1', dhcpStart: '192.168.50.10', dhcpEnd: '192.168.50.200' });
  });

  it('an old AP backup (192.168.1.x) cannot bring the old subnet back on rollback', async () => {
    ctx = await createTestContext();
    const env = (ctx.container.providers.wifi as MockWifiProvider).env;
    const ap = ctx.container.providers.accessPoint as MockAccessPointProvider;
    env.saveSetting('mock.ap.backup.old1', { ...env.ap.config, ssid: 'Before', ipAddress: '192.168.1.1', dhcpStart: '192.168.1.10', dhcpEnd: '192.168.1.200' });
    await ap.restore({ id: 'old1', createdAt: '' });
    expect(env.ap.config).toMatchObject({ ssid: 'Before', ipAddress: '192.168.50.1', dhcpStart: '192.168.50.10', dhcpEnd: '192.168.50.200' });
  });
});

describe('uplink / AP subnet conflict', () => {
  it('detects overlapping networks', () => {
    expect(subnetsOverlap({ ip: '192.168.50.23', prefixLength: 24 }, { ip: '192.168.50.1', prefixLength: 24 })).toBe(true);
    expect(subnetsOverlap({ ip: '192.168.0.10', prefixLength: 16 }, { ip: '192.168.50.1', prefixLength: 24 })).toBe(true);
    expect(subnetsOverlap({ ip: '192.168.1.23', prefixLength: 24 }, { ip: '192.168.50.1', prefixLength: 24 })).toBe(false);
    expect(cidrOf('192.168.50.1', 24)).toBe('192.168.50.0/24');
    expect(MOCK_NETWORKS.find((n) => n.ssid === 'Legacy-Router-50')!.subnet).toBe('192.168.50');
  });

  it('refuses an uplink in the AP subnet with a clear error and restores the previous connection', async () => {
    ctx = await createTestContext();
    const li = await login(ctx);
    await scanAndWait(li);
    expect((await connectAndWait(li, { ssid: 'Rascal-Home', savedNetworkId: 1 })).status).toBe('succeeded');
    const op = await connectAndWait(li, { ssid: 'Legacy-Router-50', password: 'legacy-50-pass' }, 15_000);
    expect(op.status).toBe('failed');
    expect(op.stage).toBe('subnet_conflict');
    expect(op.message).toMatch(/192\.168\.50\.\d+\/24, which overlaps the device's access point network 192\.168\.50\.0\/24/);
    expect(op.result as WifiConnectResultDto).toMatchObject({ rollbackVerified: true, restoredSsid: 'Rascal-Home' });
    const st = (await li.agent.get('/api/wifi/status').expect(200)).body.data as WifiStatusDto;
    expect(st).toMatchObject({ ssid: 'Rascal-Home', subnetConflict: null });
  });

  it('reports a conflict when the station ends up in the AP subnet on its own (auto-connect)', async () => {
    ctx = await createTestContext();
    const li = await login(ctx);
    const env = (ctx.container.providers.wifi as MockWifiProvider).env;
    env.simulateStaAutoConnect(MOCK_NETWORKS.find((n) => n.ssid === 'Legacy-Router-50')!);
    const st = (await li.agent.get('/api/wifi/status').expect(200)).body.data as WifiStatusDto;
    expect(st.subnetConflict).toMatch(/Legacy-Router-50.*overlaps.*192\.168\.50\.0\/24/);
  });
});

describe('Linux health during the migration window', () => {
  it('ap0 may carry the old and the new address; the configured one counts', () => {
    const ip = parseIpAddrJson(JSON.stringify([{ address: 'dc:a6:32:00:00:02', addr_info: [{ family: 'inet', local: '192.168.1.1', prefixlen: 24 }, { family: 'inet', local: '192.168.50.1', prefixlen: 24 }] }]));
    expect(ip.ipv4All).toEqual([{ address: '192.168.1.1', prefixLength: 24 }, { address: '192.168.50.1', prefixLength: 24 }]);
  });
});

/** Root library with bash; device commands are shell-function stubs. */
describe('rascal-common.sh AP network (bash)', () => {
  const ROOT = path.resolve(__dirname, '../..');
  const common = path.join(ROOT, 'deploy/system/rascal-common.sh');
  function run(files: Record<string, string>, body: string): { out: string; dir: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdm-apnet-sh-'));
    for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), c);
    const script = `set -u
source '${common}'
D='${dir}'
RASCAL_CONF="$D/helper.conf"; AP_NETWORK_CONF="$D/ap-network.conf"; DNSMASQ_CONF="$D/dnsmasq.conf"; RUN_DIR="$D"; AP_NET_TRANSITION_FILE="$D/transition"
logger() { :; }; chown() { :; }; install() { :; }
rascal_trusted_file() { [[ -f "$1" && ! -L "$1" ]]; }
stat() { echo 0; }
${body}`;
    return { out: execFileSync('bash', ['-c', script], { encoding: 'utf8', timeout: 20_000 }), dir };
  }

  it('without ap-network.conf an existing installation keeps its old network (no silent switch)', () => {
    const legacyHelper = run({ 'helper.conf': 'AP_ADDRESS=192.168.1.1/24\n' }, 'rascal_load_conf; echo "$AP_ADDRESS $AP_DHCP_START $AP_DHCP_END $AP_NETWORK_SOURCE"');
    expect(legacyHelper.out.trim()).toBe('192.168.1.1/24 192.168.1.10 192.168.1.200 helper.conf');
    const legacyDnsmasq = run({ 'dnsmasq.conf': 'interface=ap0\ndhcp-range=192.168.1.10,192.168.1.200,255.255.255.0,12h\n' }, 'rascal_load_conf; echo "$AP_ADDRESS $AP_NETWORK_SOURCE"');
    expect(legacyDnsmasq.out.trim()).toBe('192.168.1.1/24 dnsmasq-legacy');
    const fresh = run({}, 'rascal_load_conf; echo "$AP_ADDRESS $AP_DHCP_START $AP_DHCP_END $AP_NETWORK_SOURCE"');
    expect(fresh.out.trim()).toBe('192.168.50.1/24 192.168.50.10 192.168.50.200 default');
    const central = run({ 'helper.conf': 'AP_ADDRESS=192.168.1.1/24\n', 'ap-network.conf': 'AP_ADDRESS=192.168.50.1/24\n' }, 'rascal_load_conf; echo "$AP_ADDRESS $AP_DHCP_START $AP_NETWORK_SOURCE"');
    expect(central.out.trim()).toBe('192.168.50.1/24 192.168.50.10 ap-network.conf');
  });

  it('refuses DHCP backups of another subnet', () => {
    const { out } = run(
      { 'ap-network.conf': 'AP_ADDRESS=192.168.50.1/24\n', old: 'dhcp-range=192.168.1.10,192.168.1.200,255.255.255.0,12h\ndhcp-option=3,192.168.1.1\n', cur: 'dhcp-range=ap0,192.168.50.10,192.168.50.200,255.255.255.0,12h\nlisten-address=192.168.50.1\n' },
      'rascal_load_conf; rascal_dnsmasq_matches_ap_network "$D/old" && echo OLD-OK || echo OLD-REFUSED; rascal_dnsmasq_matches_ap_network "$D/cur" && echo CUR-OK',
    );
    expect(out.trim().split('\n')).toEqual(['OLD-REFUSED', 'CUR-OK']);
  });

  it('assigns the central address, removes a stale one, keeps the old one only during a pending migration', () => {
    const body = `rascal_load_conf
      ip() { if [[ "$1" == "-4" ]]; then printf '3: ap0    inet 192.168.1.1/24 brd x scope global ap0\\n3: ap0    inet 192.168.50.1/24 brd x scope global ap0\\n' | awk '{print}'; else echo "ip $*" >> "$D/calls"; fi; }
      : > "$D/calls"; rascal_ap_assign_address; cat "$D/calls"; echo ---
      printf 'OLD_ADDRESS=192.168.1.1/24\\n' > "$AP_NET_TRANSITION_FILE"
      : > "$D/calls"; rascal_ap_assign_address; cat "$D/calls"`;
    const { out } = run({ 'ap-network.conf': 'AP_ADDRESS=192.168.50.1/24\n' }, body);
    const [first, second] = out.split('---\n');
    expect(first).toMatch(/ip addr replace 192\.168\.50\.1\/24 dev ap0/);
    expect(first).toMatch(/ip addr del 192\.168\.1\.1\/24 dev ap0/);
    expect(second).not.toMatch(/addr del/);
  });

  it('detects an uplink in the AP subnet', () => {
    const body = `rascal_load_conf
      ip() { printf '4: wlan0    inet 192.168.50.23/24 brd 192.168.50.255 scope global dynamic wlan0\\n'; }
      rascal_uplink_conflict && echo "CONFLICT: $UPLINK_CONFLICT"`;
    expect(run({ 'ap-network.conf': 'AP_ADDRESS=192.168.50.1/24\n' }, body).out).toMatch(/CONFLICT: wlan0 has 192\.168\.50\.23\/24, which overlaps the access point network 192\.168\.50\.1\/24/);
  });

  it('the migration script keeps the old address during the switch and has a dead-man revert', () => {
    const mig = fs.readFileSync(path.join(ROOT, 'scripts/migrate-ap-network.sh'), 'utf8');
    expect(mig).toMatch(/ip addr add "\$TARGET" dev "\$AP_IF"/);
    expect(mig).toMatch(/systemd-run --unit="\$UNIT" --on-active=/);
    expect(mig).toMatch(/overlaps the new AP network/);
    expect(mig).toMatch(/still contains \$OLD_IP/);
    expect(execFileSync('bash', ['-n', path.join(ROOT, 'scripts/migrate-ap-network.sh')], { encoding: 'utf8' })).toBe('');
    const update = fs.readFileSync(path.join(ROOT, 'scripts/update.sh'), 'utf8');
    expect(update).toMatch(/Recording the current AP network/);
  });
});
