import type { AccessPointState, ApBand, ApCapabilitiesDto, ApHealthDto, ConnectedClientDto, RadioCapabilitiesDto } from '@shared/types';
import type { ApConfig } from '../../models';

export interface ApRuntimeStatus {
  state: AccessPointState;
  macAddress: string | null;
  /** Real radio channel (iw) when available. */
  channel: number;
  band: ApBand;
  frequencyMhz: number;
  uptimeSeconds: number | null;
  clientCount: number;
}

export interface ApBackup {
  id: string;
  createdAt: string;
}

export interface SetChannelOptions {
  /**
   * Write a root-owned, expiring channel override so the AP start-up script uses this channel
   * instead of deriving one (explicit request vs. normal boot).
   */
  override: boolean;
  ttlSeconds?: number;
  /** Expected DFS Channel Availability Check; the AP is only ready after it (AP-ENABLED). */
  cacMs?: number;
}

/**
 * The AP did not reach AP-ENABLED on the requested channel. Thrown by setChannel().
 * failure: country_update_timeout | cac_timeout | dfs_failed | radar | no_ir | service_failed |
 *          enable_timeout | not_allowed | wrong_channel | busy | timeout | error
 */
export class ApStartFailure extends Error {
  constructor(
    message: string,
    readonly failure: string,
    readonly details: { phase?: string | null; diagnostic?: string | null; fallbackChannel?: number | null } = {},
  ) {
    super(message);
    this.name = 'ApStartFailure';
  }
}

/** Human-readable explanation of an AP start failure code. */
export function apStartFailureText(failure: string, channel: number | null): string {
  const ch = channel !== null ? `channel ${channel}` : 'the channel';
  switch (failure) {
    case 'country_update_timeout':
      return `hostapd stayed in COUNTRY_UPDATE on ${ch}: the kernel never confirmed the regulatory domain (often a country announced by the upstream router differs from the configured one).`;
    case 'cac_timeout':
      return `The DFS radar check (CAC) on ${ch} did not complete in time; AP-ENABLED was never reported.`;
    case 'dfs_failed':
    case 'radar':
      return `The DFS radar check on ${ch} failed or radar was detected.`;
    case 'no_ir':
      return `${ch} does not allow the access point to initiate transmissions (No-IR).`;
    case 'service_failed':
      return 'The access point service failed to start.';
    case 'enable_timeout':
      return `hostapd did not reach AP-ENABLED on ${ch} in time.`;
    case 'not_allowed':
      return `The access point may not use ${ch} under the current regulatory/hardware state.`;
    case 'wrong_channel':
      return `The access point came up, but not on ${ch}.`;
    case 'busy':
      return 'Another network change held the network lock.';
    case 'timeout':
      return `The access point change on ${ch} did not finish in time.`;
    default:
      return `The access point could not be started on ${ch}.`;
  }
}

export interface IAccessPointProvider {
  readonly interfaceName: string;

  initialize(): Promise<void>;
  dispose(): Promise<void>;

  capabilities(): ApCapabilitiesDto;
  getConfig(): Promise<ApConfig>;
  getStatus(): Promise<ApRuntimeStatus>;
  /** Broadcast + AP address + DHCP + real channel, checked together. */
  getHealth(): Promise<ApHealthDto>;
  /** Hardware/regulatory channel capabilities (iw phy + iw reg). Cached unless `fresh`. */
  getRadioCapabilities(fresh?: boolean): Promise<RadioCapabilitiesDto>;
  getClients(): Promise<ConnectedClientDto[]>;

  backup(): Promise<ApBackup>;
  restore(backup: ApBackup): Promise<void>;
  applyConfig(next: ApConfig, changedFields: string[]): Promise<void>;
  /** Moves the AP to the given channel (restart) so it matches the station interface. */
  setChannel(channel: number, band: ApBand, options: SetChannelOptions): Promise<void>;
  clearChannelOverride(): Promise<void>;
  /** Restore local access: restart AP, make sure the AP address and DHCP are up. */
  ensureUp(): Promise<void>;
  /** Lift the quarantine of a DFS channel (manual, audited). */
  clearDfsQuarantine(channel: number | 'all'): Promise<void>;
  /** Diagnostic bundles collected after failed AP starts (newest first). */
  listDiagnostics(): Promise<{ name: string; sizeBytes: number | null }[]>;
  readDiagnostic(name: string): Promise<string>;
  collectDiagnostics(tag: string): Promise<string | null>;
}
