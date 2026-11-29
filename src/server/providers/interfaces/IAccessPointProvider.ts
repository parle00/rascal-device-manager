import type { AccessPointState, ApBand, ApCapabilitiesDto, ConnectedClientDto } from '@shared/types';
import type { ApConfig } from '../../models';

export interface ApRuntimeStatus {
  state: AccessPointState;
  macAddress: string | null;
  channel: number;
  frequencyMhz: number;
  uptimeSeconds: number | null;
  clientCount: number;
}

export interface ApBackup {
  id: string;
  createdAt: string;
}

export interface IAccessPointProvider {
  readonly interfaceName: string;

  initialize(): Promise<void>;
  dispose(): Promise<void>;

  capabilities(): ApCapabilitiesDto;
  getConfig(): Promise<ApConfig>;
  getStatus(): Promise<ApRuntimeStatus>;
  getClients(): Promise<ConnectedClientDto[]>;

  /** Snapshot of the current configuration files / state, restorable with `restore`. */
  backup(): Promise<ApBackup>;
  restore(backup: ApBackup): Promise<void>;
  /** Writes the new configuration and restarts the AP (and DHCP if needed). */
  applyConfig(next: ApConfig, changedFields: string[]): Promise<void>;
  /** Moves the AP to the given channel so it matches the station interface (single radio). */
  setChannel(channel: number, band: ApBand): Promise<void>;
  /** Makes sure the local AP and DHCP services are running ("restore local access"). */
  ensureUp(): Promise<void>;
}
