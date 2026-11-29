import type { ApBand, ApChannelImpact, RadioCapabilitiesDto, RadioChannelDto, WifiBand } from '@shared/types';

/**
 * Channel policy for the shared radio (AP + STA). Pure and unit tested.
 *
 * The STA may join any channel the regulatory domain does not disable (DFS channels included:
 * a client does not need radar detection). The AP, however, must transmit on the same channel
 * (single radio, "#channels <= 1"), so the AP rules decide whether the network is joinable:
 *   - disabled channel                         → never
 *   - No-IR channel without radar detection    → never (AP may not initiate radiation)
 *   - radar (DFS) channel                      → only with radar detection handled by the driver
 *                                                (brcmfmac: DFS_OFFLOAD), DFS state not
 *                                                "unavailable" (recent radar: non-occupancy
 *                                                period) and a CAC no longer than the limit
 * Regulatory and radar protections are never bypassed; the AP waits for the full CAC.
 */

export interface ChannelAssessment {
  impact: ApChannelImpact;
  staAllowed: boolean;
  apAllowed: boolean;
  dfs: boolean;
  /** CAC the AP must wait before it may transmit (0 when already "available"). */
  cacMs: number;
  reason: string | null;
}

export function evaluateApChannel(ch: Omit<RadioChannelDto, 'band' | 'staAllowed' | 'apAllowed' | 'apReason'>, caps: Pick<RadioCapabilitiesDto, 'dfsOffload' | 'country' | 'dfsMaxCacSeconds'>): { apAllowed: boolean; apReason: string | null } {
  const where = caps.country ? `regulatory domain ${caps.country}` : 'the regulatory domain';
  if (ch.disabled) return { apAllowed: false, apReason: `Channel ${ch.channel} is disabled by ${where}.` };
  if (ch.radar) {
    if (!caps.country || caps.country === '00') return { apAllowed: false, apReason: 'DFS channels need a country code; the world regulatory domain does not allow an access point here.' };
    if (!caps.dfsOffload) {
      return { apAllowed: false, apReason: `Channel ${ch.channel} is a DFS (radar) channel. The access point would need radar detection, which this Wi-Fi driver does not provide (no DFS offload).` };
    }
    if (ch.dfsState === 'unavailable') {
      return { apAllowed: false, apReason: `Radar was detected recently on channel ${ch.channel}. It is blocked for the regulatory non-occupancy period (usually 30 minutes).` };
    }
    const cac = ch.cacMs ?? 60_000;
    if (ch.dfsState !== 'available' && cac > caps.dfsMaxCacSeconds * 1000) {
      return {
        apAllowed: false,
        apReason: `Channel ${ch.channel} requires a ${Math.round(cac / 1000)} s radar check (weather-radar band), longer than the configured limit of ${caps.dfsMaxCacSeconds} s.`,
      };
    }
    return { apAllowed: true, apReason: null };
  }
  if (ch.noIr) return { apAllowed: false, apReason: `Channel ${ch.channel} is "No-IR" in ${where}: an access point may not initiate transmissions there.` };
  return { apAllowed: true, apReason: null };
}

export function findChannel(caps: RadioCapabilitiesDto, frequencyMhz: number): RadioChannelDto | undefined {
  return caps.channels.find((c) => c.frequencyMhz === frequencyMhz);
}

export function assessChannel(target: { channel: number; band: WifiBand; frequencyMhz: number }, ap: { channel: number; band: ApBand }, caps: RadioCapabilitiesDto): ChannelAssessment {
  if (target.band === '6GHz') {
    return { impact: 'unsupported', staAllowed: false, apAllowed: false, dfs: false, cacMs: 0, reason: '6 GHz is not supported by this Wi-Fi hardware.' };
  }
  const ch = findChannel(caps, target.frequencyMhz);
  if (!ch) {
    return { impact: 'unsupported', staAllowed: false, apAllowed: false, dfs: false, cacMs: 0, reason: `Channel ${target.channel} (${target.frequencyMhz} MHz) is not offered by this Wi-Fi hardware.` };
  }
  if (!ch.staAllowed) return { impact: 'unsupported', staAllowed: false, apAllowed: false, dfs: ch.radar, cacMs: 0, reason: ch.apReason ?? `Channel ${ch.channel} is disabled.` };

  // Independent radios: the AP keeps its own channel.
  if (caps.mode === 'dual' || caps.maxConcurrentChannels > 1) {
    return { impact: 'none', staAllowed: true, apAllowed: ch.apAllowed, dfs: ch.radar, cacMs: 0, reason: null };
  }
  if (!ch.apAllowed) return { impact: 'unsupported', staAllowed: true, apAllowed: false, dfs: ch.radar, cacMs: 0, reason: ch.apReason };

  const sameChannel = target.channel === ap.channel && target.band === ap.band;
  const cacMs = ch.radar && !sameChannel && ch.dfsState !== 'available' ? (ch.cacMs ?? 60_000) : 0;
  const impact: ApChannelImpact = sameChannel ? 'none' : target.band !== ap.band ? 'band-change' : 'channel-change';
  return { impact, staAllowed: true, apAllowed: true, dfs: ch.radar, cacMs, reason: null };
}

/** Builds the per-channel DTO list (apAllowed / apReason) from raw phy channel data. */
export function buildChannels(raw: Omit<RadioChannelDto, 'band' | 'staAllowed' | 'apAllowed' | 'apReason'>[], caps: Pick<RadioCapabilitiesDto, 'dfsOffload' | 'country' | 'dfsMaxCacSeconds'>): RadioChannelDto[] {
  return raw.map((c) => {
    const band: WifiBand = c.frequencyMhz < 3000 ? '2.4GHz' : c.frequencyMhz < 5925 ? '5GHz' : '6GHz';
    const ap = evaluateApChannel(c, caps);
    return { ...c, band, staAllowed: !c.disabled, apAllowed: ap.apAllowed, apReason: ap.apReason };
  });
}

/** Strips band suffixes so "Net-5G-ab" and "Net-2.4G-ab" match. */
export function ssidFamily(ssid: string): string {
  return ssid
    .toLowerCase()
    .replace(/[-_ ]?(5\s?g(hz)?|2[.,]?4\s?g(hz)?|2g|ac|ax)(?=$|[-_ ])/g, '')
    .replace(/[-_ ]+/g, '-')
    .replace(/^-|-$/g, '');
}

/** Same router heuristic: MAC differs only in the last octet (or two), or the SSID family matches. */
export function looksLikeSameRouter(a: { ssid: string; bssid: string }, b: { ssid: string; bssid: string }): boolean {
  if (a.bssid === b.bssid) return false;
  const pa = a.bssid.split(':');
  const pb = b.bssid.split(':');
  const sameMacPrefix = pa.slice(1, 5).join(':') === pb.slice(1, 5).join(':'); // ignores locally-administered bit in octet 0
  const famA = ssidFamily(a.ssid);
  return (sameMacPrefix && pa.length === 6) || (famA.length > 0 && famA === ssidFamily(b.ssid));
}
