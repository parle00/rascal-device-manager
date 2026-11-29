import type { ApBand, ApChannelImpact, RadioCapabilitiesDto, RadioChannelDto, RegulatoryInfoDto, RegulatoryKind, WifiBand } from '@shared/types';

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
 *
 * 1.1.3 (findings on the Raspberry Pi 4 / BCM4345/6): an advertised DFS_OFFLOAD is not proof that
 * DFS works — hostapd stayed in COUNTRY_UPDATE and never completed a CAC. DFS for the AP is
 * therefore an explicit experimental opt-in and additionally requires a consistent regulatory
 * domain: a real country (not 98 = intersected / 99 = driver / 00 = world) equal to the configured
 * country_code, with a DFS region. Failed DFS channels are quarantined. Non-DFS channels only
 * follow the kernel's channel flags.
 */

export function classifyAlpha2(alpha2: string | null | undefined): RegulatoryKind {
  if (!alpha2) return 'unknown';
  if (alpha2 === '00') return 'world';
  if (alpha2 === '98') return 'intersected';
  if (alpha2 === '99') return 'driver';
  return /^[A-Z]{2}$/.test(alpha2) ? 'country' : 'unknown';
}

/** Why the regulatory state does not allow a DFS access point (null = consistent). */
export function dfsRegulatoryProblem(reg: RegulatoryInfoDto): string | null {
  const g = reg.global;
  if (!g) return 'The regulatory domain could not be read.';
  if (g.kind === 'intersected') {
    return 'The regulatory domain is an intersection of conflicting settings (code 98, usually the configured country combined with the country announced by the upstream router). DFS is not allowed in this state.';
  }
  if (g.kind === 'world') return 'The world regulatory domain (00) is active; DFS needs a country.';
  if (g.kind !== 'country') return `The regulatory domain ${g.alpha2} is not a country code.`;
  if (reg.configuredCountry && g.alpha2 !== reg.configuredCountry) {
    return `The regulatory domain is ${g.alpha2}${reg.countryIeSuspected ? ' (announced by the upstream router — country IE)' : ''}, but the access point is configured for ${reg.configuredCountry}. DFS is not used while they differ.`;
  }
  if (!g.dfsRegion || g.dfsRegion === 'DFS-UNSET') return `The regulatory domain ${g.alpha2} has no DFS region.`;
  if (reg.phy?.kind === 'intersected') return 'The radio uses an intersected regulatory domain (98); DFS is not allowed in this state.';
  return null;
}

type PolicyCaps = Pick<RadioCapabilitiesDto, 'dfsOffload' | 'country' | 'dfsMaxCacSeconds'> & Partial<Pick<RadioCapabilitiesDto, 'dfsExperimental' | 'regulatory' | 'quarantine'>>;

export interface ChannelAssessment {
  impact: ApChannelImpact;
  staAllowed: boolean;
  apAllowed: boolean;
  dfs: boolean;
  /** CAC the AP must wait before it may transmit (0 when already "available"). */
  cacMs: number;
  reason: string | null;
}

export function evaluateApChannel(ch: Omit<RadioChannelDto, 'band' | 'staAllowed' | 'apAllowed' | 'apReason'>, caps: PolicyCaps): { apAllowed: boolean; apReason: string | null } {
  const where = caps.country ? `regulatory domain ${caps.country}` : 'the regulatory domain';
  if (ch.disabled) {
    const ie = caps.regulatory?.countryIeSuspected ? ' (announced by the upstream router — country IE)' : '';
    return { apAllowed: false, apReason: `Channel ${ch.channel} is disabled by ${where}${ie}.` };
  }
  if (ch.radar) {
    if (!caps.dfsExperimental) {
      return {
        apAllowed: false,
        apReason: `Channel ${ch.channel} is a DFS (radar) channel. DFS for the local access point is experimental and disabled: on the test device (BCM4345/6) hostapd never completed the radar check although the driver advertises DFS offload.`,
      };
    }
    if (!caps.country || caps.country === '00') return { apAllowed: false, apReason: 'DFS channels need a country code; the world regulatory domain does not allow an access point here.' };
    const regProblem = caps.regulatory ? dfsRegulatoryProblem(caps.regulatory) : null;
    if (regProblem) return { apAllowed: false, apReason: regProblem };
    if (!caps.dfsOffload) {
      return { apAllowed: false, apReason: `Channel ${ch.channel} is a DFS (radar) channel. The access point would need radar detection, which this Wi-Fi driver does not provide (no DFS offload).` };
    }
    const q = caps.quarantine?.find((x) => x.channel === ch.channel);
    if (q) {
      return {
        apAllowed: false,
        apReason: `Channel ${ch.channel} is in quarantine for another ${Math.ceil(q.remainingSeconds / 60)} min after a failed access point start (${q.reason.replace(/_/g, ' ')}).`,
      };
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
export function buildChannels(raw: Omit<RadioChannelDto, 'band' | 'staAllowed' | 'apAllowed' | 'apReason'>[], caps: PolicyCaps): RadioChannelDto[] {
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
