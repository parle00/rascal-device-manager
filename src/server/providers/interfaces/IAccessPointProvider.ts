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
}
