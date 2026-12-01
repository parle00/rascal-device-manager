/**
 * 1.1.4 — field report after moving the Ubuntu system from USB to the SD card:
 *   transaction=wifi.connect remaining=0s previous_boot=1 attempts=16 → endless rollback loop.
 *   WIFI_SERVICE=netplan-wpa-wlan0.service does not exist on the new system (NetworkManager +
 *   wpa_supplicant manage wlan0), so every rollback failed and was retried every 30 s forever.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { WifiStatusDto } from '../../src/shared/types';
import type { MockWifiProvider } from '../../src/server/providers/mock/MockWifiProvider';
import type { MockNetworkGuard } from '../../src/server/providers/mock/MockNetworkGuard';
import type { MockEnvironment } from '../../src/server/providers/mock/MockEnvironment';
import { GUARD_MAX_ROLLBACK_ATTEMPTS } from '../../src/server/providers/interfaces';
import { parseGuardFailure, parseGuardTxn } from '../../src/server/providers/linux/parsers';
import { connectAndWait, createTestContext, login, scanAndWait, type LoggedIn, type TestContext } from './helpers';

let ctx: TestContext;
afterEach(async () => ctx?.close());

const ID = '0b8f2f8e-1111-4c4c-9d9d-123456789abc';

async function setup() {
  ctx = await createTestContext();
  const li = await login(ctx);
  const env = (ctx.container.providers.wifi as MockWifiProvider).env;
  const guard = ctx.container.providers.guard as MockNetworkGuard;
  await scanAndWait(li);
  expect((await connectAndWait(li, { ssid: 'Rascal-Home', savedNetworkId: 1 })).status).toBe('succeeded');
  return { li, env, guard };
}

const wifiStatus = async (li: LoggedIn) => (await li.agent.get('/api/wifi/status').expect(200)).body.data as WifiStatusDto;

/** A wifi.connect transaction as left behind by an earlier boot / another installation. */
function leftoverTxn(env: MockEnvironment, over: Partial<NonNullable<MockEnvironment['txn']>> = {}) {
  env.txn = {
    id: ID,
    kind: 'wifi.connect',
    wifiBackupId: 'w-old',
    apBackupId: null,
    previousChannel: 6,
    previousBand: '2.4GHz',
    previousSsid: 'Rascal-Home',
    bootId: 'boot-of-the-usb-installation',
    deadlineMono: 0,
    ...over,
  };
}

describe('endless rollback loop (mock guard mirrors rascal_rollback)', () => {
  it('a leftover transaction with 16 attempts is closed as FAILED at once — no network action, record kept', async () => {
    const { li, env, guard } = await setup();
    leftoverTxn(env, { attempts: 16, lastDetail: 'wifi_restore: netplan-wpa-wlan0.service not found' });
    const restarts = env.apRestarts;
    const station = env.station.network?.ssid;

    await guard.check();

    expect(env.txn).toBeNull();
    expect(env.apRestarts).toBe(restarts); // the healthy AP was not touched
    expect(env.station.network?.ssid).toBe(station); // the station was not disconnected
    expect(env.failedTxn).toMatchObject({ id: ID, attempts: 16, fromPreviousBoot: true, acked: false });
    expect(env.failedTxn!.reason).toMatch(/16 attempt.*netplan-wpa-wlan0/);

    // The panel is not blocked any more and shows the terminal failure until acknowledged.
    const st = await wifiStatus(li);
    expect(st.networkGuard.pending).toBe(false);
    expect(st.networkGuard.lastFailure).toMatchObject({ id: ID, attempts: 16, fromPreviousBoot: true });
    await li.agent.post('/api/wifi/recover/acknowledge').set('x-csrf-token', li.csrf).send({ id: ID }).expect(200);
    expect((await wifiStatus(li)).networkGuard.lastFailure).toBeNull();
    expect(env.failedTxn).toMatchObject({ id: ID, acked: true }); // record kept

    // Further guard ticks do nothing network-related.
    await guard.check();
    await guard.check();
    expect(env.apRestarts).toBe(restarts);
    expect(env.timeline.filter((e) => e === 'guard:rollback')).toHaveLength(0);
  });

  it(`a rollback that never verifies is attempted at most ${GUARD_MAX_ROLLBACK_ATTEMPTS} times, then terminal`, async () => {
    const { env, guard } = await setup();
    leftoverTxn(env, { bootId: ctx.container.clock.bootId(), deadlineMono: 0 }); // current boot, deadline passed
    env.faults.failRestores = 100; // the Wi-Fi restore keeps failing
    const results = [];
    for (let i = 0; i < 6; i++) results.push(await guard.rollbackNow({ reason: 'manual' }));
    expect(env.timeline.filter((e) => e === 'guard:rollback')).toHaveLength(GUARD_MAX_ROLLBACK_ATTEMPTS);
    expect(env.timeline.filter((e) => e === 'guard:give-up')).toHaveLength(1);
    expect(results[GUARD_MAX_ROLLBACK_ATTEMPTS - 1]!.detail).toMatch(/gave up after 3 attempt/);
    expect(results.slice(GUARD_MAX_ROLLBACK_ATTEMPTS).every((r) => r.detail === 'No pending transaction')).toBe(true);
    expect(env.txn).toBeNull();
    expect(env.failedTxn).toMatchObject({ attempts: 3, fromPreviousBoot: false });
  });

  it('retries do not interrupt a healthy access point and are spaced out', async () => {
    const { env, guard } = await setup();
    leftoverTxn(env, { bootId: ctx.container.clock.bootId(), previousChannel: 11 }); // AP is on 6, previous channel 11
    env.faults.failRestores = 100;
    await guard.rollbackNow({ reason: 'manual' }); // attempt 1 may move the AP back to channel 11
    const afterFirst = env.apRestarts;
    expect(env.txn?.attempts).toBe(1);
    // An automatic retry right away is not due yet (ROLLBACK_RETRY_INTERVAL).
    expect((await guard.rollbackNow({ reason: 'guard' })).detail).toMatch(/too recent/);
    expect(env.txn?.attempts).toBe(1);
    await guard.rollbackNow({ reason: 'manual' }); // attempt 2: AP healthy → not restarted again
    expect(env.apRestarts).toBe(afterFirst);
    const steps = (await guard.rollbackNow({ reason: 'manual' })).steps; // attempt 3 → terminal
    expect(steps.find((s) => s.id === 'ap_channel')).toMatchObject({ status: 'skipped', detail: expect.stringMatching(/healthy.*not interrupted/) });
    expect(env.apRestarts).toBe(afterFirst);
    expect(env.txn).toBeNull();
  });

  it('a transaction from an earlier boot does not cut the current station connection or restart a healthy AP', async () => {
    const { env, guard } = await setup();
    leftoverTxn(env);
    const restarts = env.apRestarts;
    const r = await guard.rollbackNow({ reason: 'guard' });
    expect(r.ok).toBe(true);
    expect(r.steps.find((s) => s.id === 'wifi_disconnect')).toMatchObject({ status: 'skipped' });
    expect(r.steps.find((s) => s.id === 'ap_channel')).toMatchObject({ status: 'skipped' });
    expect(env.station.network?.ssid).toBe('Rascal-Home');
    expect(env.apRestarts).toBe(restarts);
    expect(env.txn).toBeNull();
  });

  it('a Wi-Fi manager that is not installed is skipped (not a failure) and nothing is restarted', async () => {
    const { env, guard } = await setup();
    env.wifiManager = 'none';
    env.faults.failRestores = 100; // would fail if a restore were attempted
    leftoverTxn(env, { bootId: ctx.container.clock.bootId() });
    const r = await guard.rollbackNow({ reason: 'manual' });
    expect(r.ok).toBe(true);
    expect(r.steps.find((s) => s.id === 'wifi_restore')).toMatchObject({ status: 'skipped', detail: expect.stringMatching(/not installed/) });
  });

  it('with no pending transaction the guard does not intervene in a healthy network', async () => {
    const { env, guard } = await setup();
    const restarts = env.apRestarts;
    const station = env.station.network?.ssid;
    const before = env.timeline.length;
    for (let i = 0; i < 5; i++) await guard.check();
    expect(env.apRestarts).toBe(restarts);
    expect(env.station.network?.ssid).toBe(station);
    expect(env.timeline.slice(before).filter((e) => e.startsWith('guard:') || e.startsWith('ap:'))).toEqual([]);
  });
});

describe('transaction status file', () => {
  it('reports the terminal failure next to "none" and keeps parsing open transactions', () => {
    const text = 'none\nLAST_FAILED_ID=0b8f2f8e-1111-4c4c-9d9d-123456789abc\nLAST_FAILED_KIND=wifi.connect\nLAST_FAILED_ATTEMPTS=16\nLAST_FAILED_AT=2026-12-01T09:00:00Z\nLAST_FAILED_PREVIOUS_BOOT=1\nLAST_FAILED_REASON=rollback not verified after 16 attempt(s)\n';
    expect(parseGuardTxn(text)).toBeNull();
    expect(parseGuardFailure(text)).toEqual({ id: ID, kind: 'wifi.connect', attempts: 16, failedAt: '2026-12-01T09:00:00Z', fromPreviousBoot: true, reason: 'rollback not verified after 16 attempt(s)' });
    expect(parseGuardFailure('none\n')).toBeNull();
  });
});

/** The real root library, run with bash; device commands are shell-function stubs that log calls. */
describe('rascal-common.sh rollback (bash, stubbed device)', () => {
  const ROOT = path.resolve(__dirname, '../..');
  const common = path.join(ROOT, 'deploy/system/rascal-common.sh');

  function run(body: string, txn: string | null) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdm-rb-'));
    if (txn !== null) fs.writeFileSync(path.join(dir, 'transaction'), txn);
    fs.writeFileSync(path.join(dir, 'hostapd.conf'), 'interface=ap0\ncountry_code=TR\nchannel=6\nhw_mode=g\n');
    fs.writeFileSync(path.join(dir, 'calls'), '');
    const script = `set -u
source '${common}'
D='${dir}'
RUN_DIR="$D"; STATE_DIR="$D"; BACKUP_DIR="$D"; TXN_FILE="$D/transaction"; TXN_STATUS_FILE="$D/transaction.status"
TXN_FAILED_FILE="$D/transaction.failed"; ROLLBACK_STATUS_FILE="$D/rollback.status"; OVERRIDE_FILE="$D/override"
WIFI_MGR_STATUS_FILE="$D/wifi-manager.status"; HOSTAPD_CONF="$D/hostapd.conf"; WPA_CONF="$D/wpa.conf"
call() { echo "$*" >> "$D/calls"; }
logger() { :; }; chown() { :; }; install() { :; }; sleep() { :; }
timeout() { shift; "$@"; }   # the real one cannot run shell-function stubs
rascal_trusted_file() { [[ -f "$1" && ! -L "$1" ]]; }
rascal_boot_id() { echo current-boot; }; rascal_uptime() { echo 1000; }
systemctl() { call systemctl "$@"; case "$1" in show) echo not-found ;; is-active) return 1 ;; *) return 0 ;; esac; }
wpa_cli() { call wpa_cli "$@"; return 1; }
nmcli() { call nmcli "$@"; return 1; }
pgrep() { return 1; }
ip() { call ip "$@"; return 0; }
hostapd_cli() { printf 'state=ENABLED\\nchannel=6\\n'; }
iw() { printf 'Interface ap0\\n\\ttype AP\\n\\tchannel 6 (2437 MHz), width: 20 MHz\\n'; }
# A healthy AP: service, broadcast, address and DHCP up on channel 6.
rascal_ap_health() { H_SERVICE=1; H_BROADCAST=1; H_IP=1; H_DHCP=1; H_CHANNEL=6; H_DRIFT=0; H_CAC=0; H_ISSUES=""; return 0; }
rascal_ap_recover() { return 0; }
rascal_wait_ap_healthy() { return 0; }
rascal_ap_restart_tracked() { call AP_RESTART "$@"; return 0; }
${body}
echo "CALLS:"; cat "$D/calls"`;
    const out = execFileSync('bash', ['-c', script], { encoding: 'utf8', timeout: 20_000 });
    const read = (f: string) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : null);
    return { out, read };
  }

  const txnFile = (attempts: number, boot = 'usb-boot') =>
    `KIND=wifi.connect\nID=${ID}\nBOOT_ID=${boot}\nDEADLINE_MONO=10\nWIFI_BACKUP=20261120T101010\nAP_BACKUP=-\nPREV_CHANNEL=6\nPREV_HW_MODE=g\nATTEMPTS=${attempts}\n`;

  it('attempts=16 from an earlier boot: closed as FAILED, record kept, no service restart, no AP restart', () => {
    const { out, read } = run('rc=0; rascal_rollback "transaction from an earlier boot" || rc=$?; echo "RC=$rc"', txnFile(16));
    expect(out).toMatch(/RC=3/);
    expect(read('transaction')).toBeNull();
    expect(read('transaction.failed')).toMatch(/FROM_PREVIOUS_BOOT=1[\s\S]*ATTEMPTS=16[\s\S]*ACKED=0/);
    expect(read('transaction.status')).toMatch(/^none\nLAST_FAILED_ID=0b8f2f8e/);
    const calls = out.split('CALLS:')[1]!;
    expect(calls).not.toMatch(/systemctl restart|AP_RESTART|wpa_cli .*disconnect|ip -4 addr flush/);
  });

  it('missing netplan-wpa-wlan0.service: the Wi-Fi step is skipped (not restarted); a healthy AP after a reboot is left alone', () => {
    const { out, read } = run('rc=0; rascal_rollback "transaction from an earlier boot" || rc=$?; echo "RC=$rc"', txnFile(0));
    expect(out).toMatch(/RC=0/);
    expect(read('transaction')).toBeNull();
    const status = read('rollback.status')!;
    expect(status).toMatch(/STATE=verified/);
    expect(status).toMatch(/STEP=wifi_disconnect:skipped:0:transaction from an earlier boot/);
    expect(status).toMatch(/STEP=wifi_restore:skipped:0:no Wi-Fi manager found for wlan0 \(configured netplan-wpa-wlan0\.service is not installed/);
    expect(status).toMatch(/STEP=ap_channel:skipped:0:access point healthy on channel 6/);
    const calls = out.split('CALLS:')[1]!;
    expect(calls).not.toMatch(/systemctl restart|AP_RESTART/);
    expect(read('wifi-manager.status')).toMatch(/MANAGER=none[\s\S]*CONFIGURED_SERVICE_LOADED=0/);
  });

  it('a failing rollback counts attempts and becomes terminal at the third', () => {
    const body = `rascal_wifi_manager() { WIFI_MGR=service; WIFI_MGR_UNIT=wpa_supplicant@wlan0.service; WIFI_CTRL_OK=0; WIFI_CONF_USED=1; }
      : > "$WPA_CONF"; echo changed > "$BACKUP_DIR/20261120T101010.wpa.conf"
      systemctl() { call systemctl "$@"; [[ "$1" == restart ]] && return 1; return 0; }
      rc=0; rascal_rollback "deadline passed" || rc=$?; echo "RC1=$rc"; grep '^ATTEMPTS=' "$TXN_FILE"
      rascal_uptime() { echo 5000; }
      rc=0; rascal_rollback "deadline passed" || rc=$?; echo "RC2=$rc"`;
    const { out, read } = run(body, txnFile(1, 'current-boot'));
    expect(out).toMatch(/RC1=1\nATTEMPTS=2/);
    expect(out).toMatch(/RC2=3/);
    expect(read('transaction')).toBeNull();
    expect(read('transaction.failed')).toMatch(/ATTEMPTS=3[\s\S]*REASON=rollback not verified after 3 attempt\(s\): wifi_restore: could not reload/);
  });

  it('retries are spaced out (no rollback every 30 s guard tick)', () => {
    const txn = txnFile(1, 'current-boot') + 'LAST_ATTEMPT_MONO=950\n';
    const { out, read } = run('rc=0; rascal_rollback "deadline passed" || rc=$?; echo "RC=$rc"', txn);
    expect(out).toMatch(/RC=2/);
    expect(read('transaction')).toMatch(/ATTEMPTS=1/);
    expect(out.split('CALLS:')[1]!.trim()).toBe('');
  });

  it('detects the real Wi-Fi manager: NetworkManager when the configured unit is not installed', () => {
    const body = `systemctl() { case "$1 $2" in "show -p") [[ "$5" == NetworkManager.service ]] && echo loaded || echo not-found ;; "is-active --quiet") [[ "$3" == NetworkManager.service ]] ;; *) return 1 ;; esac; }
      nmcli() { echo "100 (connected)"; }
      wpa_cli() { echo PONG; }
      rascal_wifi_manager; echo "MGR=$WIFI_MGR UNIT=$WIFI_MGR_UNIT CTRL=$WIFI_CTRL_OK"
      systemctl() { case "$1 $2" in "show -p") [[ "$5" == netplan-wpa-wlan0.service ]] && echo loaded || echo not-found ;; "is-active --quiet") [[ "$3" == netplan-wpa-wlan0.service ]] ;; *) return 1 ;; esac; }
      rascal_wifi_manager; echo "MGR=$WIFI_MGR UNIT=$WIFI_MGR_UNIT"`;
    const { out } = run(body, null);
    expect(out).toMatch(/MGR=networkmanager UNIT= CTRL=1/);
    expect(out).toMatch(/MGR=service UNIT=netplan-wpa-wlan0\.service/);
  });

  it('the helper refuses to restart a unit that is not installed', () => {
    const helper = fs.readFileSync(path.join(ROOT, 'deploy/helper/rascal-helper'), 'utf8');
    expect(helper).toMatch(/service-restart\)[\s\S]*rascal_unit_loaded "\$1" \|\| die "unit \$1 is not installed/);
  });
});
