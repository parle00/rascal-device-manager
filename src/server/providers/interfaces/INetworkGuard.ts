import type { ApBand } from '@shared/types';

/**
 * A network transaction recorded *outside* the Node.js process (root-owned file on the device).
 * If the panel crashes or is killed mid-change, the independent guard (systemd timer, see
 * deploy/system/rascal-network-guard) rolls back once the deadline has passed.
 */
export interface GuardTransaction {
  id: string;
  kind: 'wifi.connect' | 'ap.config';
  deadlineAt: string;
  wifiBackupId: string | null;
  apBackupId: string | null;
  previousChannel: number | null;
  previousBand: ApBand | null;
  previousSsid: string | null;
}

export interface INetworkGuard {
  initialize(): Promise<void>;
  dispose(): Promise<void>;
  begin(txn: GuardTransaction): Promise<void>;
  end(id: string): Promise<void>;
  pending(): Promise<GuardTransaction | null>;
  /** Runs the guard's own rollback now, independent of the services' rollback logic. */
  rollbackNow(): Promise<{ ok: boolean; detail: string }>;
}
