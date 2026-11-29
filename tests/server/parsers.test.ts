import { describe, expect, it } from 'vitest';
import {
  cpuUsageBetween,
  decodeWpaString,
  hostapdSsid,
  parseConfigFile,
  parseDhcpRange,
  parseDnsmasqLeases,
  parseGuardTxn,
  parseIwInfo,
  parseIwLink,
  parseIwStationDump,
  parseJournalJson,
  parseKeyValue,
  parseMeminfo,
  parseProcStat,
  parseSystemctlShow,
  parseWpaListNetworks,
  parseWpaScanResults,
  securityFromFlags,
} from '../../src/server/providers/linux/parsers';

describe('wpa_cli parsers', () => {
  it('parses scan_results including escaped and hidden SSIDs', () => {
    const out = [
      'bssid / frequency / signal level / flags / ssid',
      'a4:2b:b0:11:22:01\t2437\t-47\t[WPA2-PSK-CCMP][WPS][ESS]\tHome',
      'f0:9f:c2:33:44:02\t5180\t-61\t[WPA2-PSK+SAE-CCMP][ESS]\tCaf\\xc3\\xa9 5G',
      '02:11:32:aa:bb:0b\t2422\t-63\t[WPA2-PSK-CCMP][ESS]\t',
      '00:3a:98:ab:cd:08\t5220\t-72\t[WPA2-EAP-CCMP][ESS]\tCorp',
    ].join('\n');
    const r = parseWpaScanResults(out);
    expect(r).toHaveLength(4);
    expect(r[0]).toEqual({ bssid: 'a4:2b:b0:11:22:01', frequencyMhz: 2437, signalDbm: -47, security: 'wpa2-psk', ssid: 'Home' });
    expect(r[1]).toMatchObject({ ssid: 'Café 5G', security: 'wpa2-wpa3' });
    expect(r[2]!.ssid).toBe('');
    expect(r[3]!.security).toBe('wpa2-enterprise');
  });

  it('maps security flags', () => {
    expect(securityFromFlags('[ESS]')).toBe('open');
    expect(securityFromFlags('[WEP][ESS]')).toBe('wep');
    expect(securityFromFlags('[WPA-PSK-CCMP+TKIP][WPA2-PSK-CCMP+TKIP][ESS]')).toBe('wpa-wpa2-psk');
    expect(securityFromFlags('[RSN-SAE-CCMP][ESS]')).toBe('wpa3-sae');
    expect(securityFromFlags('[WPA-PSK-TKIP][ESS]')).toBe('wpa-psk');
  });

  it('decodes printf_encode escapes', () => {
    expect(decodeWpaString('a\\"b\\\\c\\x41')).toBe('a"b\\cA');
  });

  it('parses status and list_networks', () => {
    expect(parseKeyValue('wpa_state=COMPLETED\nssid=Home\nip_address=192.168.0.5')).toMatchObject({ wpa_state: 'COMPLETED', ssid: 'Home' });
    const list = parseWpaListNetworks('network id / ssid / bssid / flags\n0\tHome\tany\t[CURRENT]\n1\tOffice\tany\t[DISABLED][TEMP-DISABLED]');
    expect(list).toEqual([
      { id: 0, ssid: 'Home', bssid: 'any', flags: ['CURRENT'] },
      { id: 1, ssid: 'Office', bssid: 'any', flags: ['DISABLED', 'TEMP-DISABLED'] },
    ]);
  });
});

describe('iw / dnsmasq / hostapd parsers', () => {
  it('parses station dump', () => {
    const out = `Station 3c:22:fb:4e:10:aa (on ap0)
\tinactive time:\t1200 ms
\trx bytes:\t123456
\ttx bytes:\t654321
\tsignal:  \t-42 [-44, -45] dBm
\tconnected time:\t3600 seconds
Station a8:5e:45:91:0c:3d (on ap0)
\tinactive time:\t40 ms`;
    const s = parseIwStationDump(out);
    expect(s[0]).toEqual({ macAddress: '3c:22:fb:4e:10:aa', inactiveMs: 1200, rxBytes: 123456, txBytes: 654321, signalDbm: -42, connectedSeconds: 3600 });
    expect(s[1]).toMatchObject({ macAddress: 'a8:5e:45:91:0c:3d', signalDbm: null, connectedSeconds: null });
  });

  it('parses iw link', () => {
    const l = parseIwLink('Connected to a4:2b:b0:11:22:01 (on wlan0)\n\tSSID: Home\n\tfreq: 2437\n\tsignal: -51 dBm\n\ttx bitrate: 72.2 MBit/s');
    expect(l).toEqual({ connected: true, bssid: 'a4:2b:b0:11:22:01', ssid: 'Home', frequencyMhz: 2437, signalDbm: -51, txBitrateMbps: 72.2 });
    expect(parseIwLink('Not connected.').connected).toBe(false);
  });

  it('parses dnsmasq leases and keeps unknown hostnames null', () => {
    const leases = parseDnsmasqLeases('1767225600 3c:22:fb:4e:10:aa 192.168.1.23 iPhone 01:3c:22\n0 da:a1:19:6f:2e:81 192.168.1.112 * *\n');
    expect(leases[0]).toMatchObject({ macAddress: '3c:22:fb:4e:10:aa', ipAddress: '192.168.1.23', hostname: 'iPhone' });
    expect(leases[1]).toMatchObject({ hostname: null, expiresAt: null });
  });

  it('reads hostapd config and SSID variants', () => {
    const conf = parseConfigFile('# comment\ninterface=ap0\nssid=Plain\nchannel=6\n');
    expect(conf).toMatchObject({ interface: 'ap0', channel: '6' });
    expect(hostapdSsid(conf)).toBe('Plain');
    expect(hostapdSsid({ ssid2: Buffer.from('Héllo').toString('hex') })).toBe('Héllo');
    expect(hostapdSsid({ ssid2: '"Quoted"' })).toBe('Quoted');
    expect(parseDhcpRange('192.168.1.10,192.168.1.200,255.255.255.0,12h')).toEqual({ start: '192.168.1.10', end: '192.168.1.200', mask: '255.255.255.0' });
    expect(parseDhcpRange('ap0,192.168.1.10,192.168.1.200,12h')?.mask).toBeNull();
  });
});

describe('/proc and systemd parsers', () => {
  it('computes CPU usage between two samples', () => {
    const a = parseProcStat('cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 1 2 3')!;
    const b = parseProcStat('cpu  150 0 150 900 0 0 0 0 0 0')!;
    expect(cpuUsageBetween(a, b)).toBe(50);
  });

  it('parses meminfo', () => {
    expect(parseMeminfo('MemTotal:        3884000 kB\nMemFree: 100 kB\nMemAvailable:    2884000 kB')).toEqual({ totalBytes: 3884000 * 1024, availableBytes: 2884000 * 1024 });
  });

  it('parses systemctl show', () => {
    const s = parseSystemctlShow('ActiveState=active\nSubState=running\nUnitFileState=enabled\nActiveEnterTimestamp=Mon 2026-11-23 10:00:00 UTC\nDescription=Rascal AP');
    expect(s).toMatchObject({ state: 'active', subState: 'running', enabled: true, description: 'Rascal AP' });
    expect(s.since).toMatch(/^2026-11-23T10:00:00/);
    expect(parseSystemctlShow('ActiveState=weird').state).toBe('unknown');
  });

  it('parses journalctl json output', () => {
    const out = [
      JSON.stringify({ __CURSOR: 'c1', __REALTIME_TIMESTAMP: '1764410400000000', PRIORITY: '4', SYSLOG_IDENTIFIER: 'hostapd', MESSAGE: 'ap0: AP-DISABLED' }),
      JSON.stringify({ __CURSOR: 'c2', __REALTIME_TIMESTAMP: '1764410401000000', PRIORITY: '6', _SYSTEMD_UNIT: 'x.service', MESSAGE: [104, 105] }),
      'not json',
    ].join('\n');
    const e = parseJournalJson(out);
    expect(e).toHaveLength(2);
    expect(e[0]).toMatchObject({ id: 'c1', level: 'warn', source: 'hostapd', message: 'ap0: AP-DISABLED' });
    expect(e[1]).toMatchObject({ level: 'info', source: 'x.service', message: 'hi' });
  });
});

describe('iw info and guard transaction parsers', () => {
  it('reads the physical channel from iw dev <if> info', () => {
    const out = 'Interface ap0\n\tifindex 4\n\taddr dc:a6:32:4b:7e:92\n\tssid Rascal-Device\n\ttype AP\n\tchannel 11 (2462 MHz), width: 20 MHz, center1: 2462 MHz\n\ttxpower 31.00 dBm';
    expect(parseIwInfo(out)).toEqual({ type: 'AP', ssid: 'Rascal-Device', channel: 11, frequencyMhz: 2462 });
    expect(parseIwInfo('Interface wlan0\n\ttype managed')).toMatchObject({ type: 'managed', channel: null });
  });

  it('parses txn-status output', () => {
    expect(parseGuardTxn('none')).toBeNull();
    const t = parseGuardTxn('KIND=wifi.connect\nID=0b8f2f8e-1111-4c4c-9d9d-123456789abc\nBOOT_ID=abc\nDEADLINE_MONO=900\nREMAINING=312\nFROM_PREVIOUS_BOOT=0\nWIFI_BACKUP=20261129T120000\nAP_BACKUP=-\nPREV_CHANNEL=6\nPREV_HW_MODE=g\nATTEMPTS=1');
    expect(t).toEqual({ kind: 'wifi.connect', id: '0b8f2f8e-1111-4c4c-9d9d-123456789abc', bootId: 'abc', remainingSeconds: 312, fromPreviousBoot: false, wifiBackupId: '20261129T120000', apBackupId: null, previousChannel: 6, previousHwMode: 'g', attempts: 1 });
    expect(parseGuardTxn('KIND=ap.config\nID=x\nBOOT_ID=old\nREMAINING=0\nFROM_PREVIOUS_BOOT=1')).toMatchObject({ fromPreviousBoot: true, remainingSeconds: 0 });
  });
});
