import { describe, expect, it } from 'vitest';
import type { RadioCapabilitiesDto, RegulatoryInfoDto } from '../../src/shared/types';
import { parseChronyTracking, parseIwPhy, parseIwReg, parseRouteGetDev, parseWiphy } from '../../src/server/providers/linux/parsers';
import { assessChannel, buildChannels, classifyAlpha2, looksLikeSameRouter, ssidFamily } from '../../src/server/services/channelPolicy';
import { classifyTlsError } from '../../src/server/providers/linux/internetProbe';

/** Excerpt modelled on `iw phy phy0 info` of the investigated Raspberry Pi 4 (BCM4345/6, brcmfmac 7.45.265). */
const IW_PHY = `Wiphy phy0
	Band 1:
		Frequencies:
			* 2412.0 MHz [1] (20.0 dBm)
			* 2437.0 MHz [6] (20.0 dBm)
			* 2484.0 MHz [14] (disabled)
	Band 2:
		Frequencies:
			* 5220.0 MHz [44] (20.0 dBm)
			* 5500.0 MHz [100] (20.0 dBm) (radar detection)
			  DFS state: usable (for 2345 sec)
			  DFS CAC time: 60000 ms
			* 5520.0 MHz [104] (20.0 dBm) (radar detection)
			  DFS state: available (for 30 sec)
			  DFS CAC time: 60000 ms
			* 5600.0 MHz [120] (20.0 dBm) (radar detection)
			  DFS state: unavailable (for 300 sec)
			  DFS CAC time: 600000 ms
			* 5620.0 MHz [124] (20.0 dBm) (radar detection)
			  DFS state: usable (for 2345 sec)
			  DFS CAC time: 600000 ms
			* 5720.0 MHz [144] (disabled)
			* 5745.0 MHz [149] (13.0 dBm) (no IR)
		Bitrates (non-HT):
			* 6.0 Mbps
	Supported commands:
		 * new_interface
		 * channel_switch
	valid interface combinations:
		 * #{ managed } <= 1, #{ P2P-device } <= 1, #{ P2P-client, P2P-GO } <= 1,
		   total <= 3, #channels <= 2
		 * #{ managed } <= 1, #{ AP } <= 1, #{ P2P-client } <= 1, #{ P2P-device } <= 1,
		   total <= 4, #channels <= 1
	Supported extended features:
		* [ 4WAY_HANDSHAKE_STA_PSK ]: 4-way handshake with PSK in station mode
		* [ DFS_OFFLOAD ]: DFS offload
`;

const regTR = (alpha2 = 'TR', dfsRegion: string | null = 'DFS-ETSI'): RegulatoryInfoDto => ({
  global: { alpha2, dfsRegion, kind: classifyAlpha2(alpha2) },
  phy: { alpha2: '99', dfsRegion: 'DFS-UNSET', kind: 'driver', selfManaged: false },
  configuredCountry: 'TR',
  matchesConfigured: alpha2 === 'TR',
  countryIeSuspected: alpha2 !== 'TR' && alpha2 !== '00',
  note: null,
  history: [],
});

/** Policy inputs; 1.1.3: DFS is an experimental opt-in (on here unless overridden). */
const caps = (over: Partial<RadioCapabilitiesDto> = {}): RadioCapabilitiesDto => {
  const info = parseIwPhy(IW_PHY);
  const dfsOffload = over.dfsOffload ?? info.dfsOffload;
  const regulatory = over.regulatory ?? regTR(over.country ?? 'TR');
  const base = { dfsOffload, country: over.country ?? 'TR', dfsMaxCacSeconds: 120, dfsExperimental: over.dfsExperimental ?? true, regulatory, quarantine: over.quarantine ?? [] };
  return {
    phy: 'phy0',
    country: 'TR',
    dfsRegion: 'DFS-ETSI',
    dfsOffload,
    dfsOffloadVerified: null,
    dfsExperimental: base.dfsExperimental,
    regulatory,
    quarantine: base.quarantine,
    lastApStart: null,
    channelSwitch: true,
    maxConcurrentChannels: 1,
    mode: 'shared',
    dfsMaxCacSeconds: 120,
    channels: buildChannels(info.channels, base),
    detectedAt: '',
    source: 'iw',
    ...over,
  };
};
const ap = { channel: 44, band: '5GHz' as const };
const ch = (channel: number, frequencyMhz: number) => ({ channel, band: frequencyMhz > 3000 ? ('5GHz' as const) : ('2.4GHz' as const), frequencyMhz });

describe('dynamic hardware capability detection', () => {
  it('parses channels, DFS state, CAC, flags, offload, CSA and the AP+STA channel limit', () => {
    const info = parseIwPhy(IW_PHY);
    expect(info.dfsOffload).toBe(true);
    expect(info.channelSwitch).toBe(true);
    expect(info.maxConcurrentChannels).toBe(1); // only the combination with managed + AP counts
    const c100 = info.channels.find((c) => c.channel === 100)!;
    expect(c100).toEqual({ channel: 100, frequencyMhz: 5500, disabled: false, noIr: false, radar: true, dfsState: 'usable', cacMs: 60000 });
    expect(info.channels.find((c) => c.channel === 144)!.disabled).toBe(true);
    expect(info.channels.find((c) => c.channel === 149)!.noIr).toBe(true);
    expect(info.channels.find((c) => c.channel === 120)!.dfsState).toBe('unavailable');
  });

  it('parses iw reg, wiphy, route and chrony output', () => {
    expect(parseIwReg('global\ncountry TR: DFS-ETSI\n\t(2400 - 2483 @ 40), (N/A, 20), (N/A)\n')).toMatchObject({ country: 'TR', dfsRegion: 'DFS-ETSI', phy: null });
    expect(parseWiphy('Interface wlan0\n\tifindex 3\n\twiphy 0\n\ttype managed')).toBe('phy0');
    expect(parseRouteGetDev('[{"dst":"1.1.1.1","gateway":"192.168.0.1","dev":"wlan0","prefsrc":"192.168.0.13"}]')).toBe('wlan0');
    expect(parseRouteGetDev('[{"dst":"1.1.1.1","dev":"eth0"}]')).toBe('eth0');
    const t = parseChronyTracking('Reference ID    : 00000000 ()\nStratum         : 0\nRef time (UTC)  : Thu Jan 01 00:00:00 1970\nLeap status     : Not synchronised\n');
    expect(t).toEqual({ stratum: 0, leapStatus: 'Not synchronised', refTime: null });
    expect(parseChronyTracking('Stratum         : 2\nRef time (UTC)  : Sun Nov 29 10:00:00 2026\nLeap status     : Normal\n')).toMatchObject({ stratum: 2, leapStatus: 'Normal', refTime: '2026-11-29T10:00:00.000Z' });
  });
});

describe('channel policy (AP and STA judged separately)', () => {
  it('allows a usable DFS channel with DFS offload and reports the CAC to wait', () => {
    const a = assessChannel(ch(100, 5500), ap, caps());
    expect(a).toMatchObject({ impact: 'channel-change', staAllowed: true, apAllowed: true, dfs: true, cacMs: 60000, reason: null });
  });

  it('needs no CAC when the DFS channel is already "available"', () => {
    expect(assessChannel(ch(104, 5520), ap, caps()).cacMs).toBe(0);
  });

  it('refuses DFS for the AP without radar detection, but explains it (the STA alone could join)', () => {
    const a = assessChannel(ch(100, 5500), ap, caps({ dfsOffload: false }));
    expect(a).toMatchObject({ impact: 'unsupported', staAllowed: true, apAllowed: false });
    expect(a.reason).toMatch(/radar detection.*no DFS offload/);
  });

  it('respects radar non-occupancy, disabled, No-IR and the CAC limit', () => {
    expect(assessChannel(ch(120, 5600), ap, caps()).reason).toMatch(/Radar was detected recently/);
    expect(assessChannel(ch(144, 5720), ap, caps())).toMatchObject({ impact: 'unsupported', staAllowed: false });
    expect(assessChannel(ch(149, 5745), ap, caps()).reason).toMatch(/No-IR/);
    expect(assessChannel(ch(124, 5620), ap, caps()).reason).toMatch(/600 s radar check/);
    expect(assessChannel(ch(100, 5500), ap, caps({ country: '00' })).reason).toMatch(/country code/);
  });

  it('leaves the AP alone with independent radios (future second Wi-Fi module)', () => {
    expect(assessChannel(ch(100, 5500), ap, caps({ mode: 'dual', maxConcurrentChannels: 2 }))).toMatchObject({ impact: 'none', cacMs: 0 });
  });

  it('recognises networks of the same router as alternatives', () => {
    expect(ssidFamily('TURKSAT-KABLONET-5G-hRQy')).toBe(ssidFamily('TURKSAT-KABLONET-2.4G-hRQy'));
    expect(looksLikeSameRouter({ ssid: 'TURKSAT-KABLONET-5G-hRQy', bssid: 'c8:3a:35:4f:21:a7' }, { ssid: 'Other', bssid: 'c8:3a:35:4f:21:a6' })).toBe(true);
    expect(looksLikeSameRouter({ ssid: 'Home-5G', bssid: 'aa:aa:aa:aa:aa:01' }, { ssid: 'Neighbour', bssid: 'bb:bb:bb:bb:bb:02' })).toBe(false);
  });
});

describe('HTTPS probe error classification', () => {
  it('separates a wrong device clock from network and certificate problems (verification stays on)', () => {
    expect(classifyTlsError('CERT_NOT_YET_VALID')).toBe('clock');
    expect(classifyTlsError('CERT_HAS_EXPIRED')).toBe('clock');
    expect(classifyTlsError('UNABLE_TO_VERIFY_LEAF_SIGNATURE')).toBe('certificate');
    expect(classifyTlsError('ECONNREFUSED')).toBe('network');
  });
});
