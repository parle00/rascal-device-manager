import type { ApBand } from '@shared/types';

/**
 * A network transaction recorded *outside* the Node.js process (root-owned file on the device).
 * If the panel crashes or is killed mid-change, the independent guard (systemd timer, see
 * deploy/system/rascal-network-guard) rolls back once the deadline has passed.
 */
export interface GuardTransaction {
  id: string;
  kind: 'wifi.connect' | 'ap.config';
  /**
   * Relative timeout. The guard stores it as boot id + monotonic deadline (uptime), so NTP
   * jumps cannot expire it early or keep it alive forever.
   */
  timeoutSeconds: number;
  wifiBackupId: string | null;
  apBackupId: string | null;
  previousChannel: number | null;
  previousBand: ApBand | null;
  previousSsid: string | null;
}

export interface PendingGuardTransaction extends Omit<GuardTransaction, 'timeoutSeconds'> {
  /** Seconds until the guard intervenes (0 when expired; 0 for a transaction of an earlier boot). */
  remainingSeconds: number;
  /** Recorded during an earlier boot: the change never completed (power loss / crash + reboot). */
  fromPreviousBoot: boolean;
}

export interface INetworkGuard {
  initialize(): Promise<void>;
  dispose(): Promise<void>;
  begin(txn: GuardTransaction): Promise<void>;
  end(id: string): Promise<void>;
  pending(): Promise<PendingGuardTransaction | null>;
  /** Runs the guard's own rollback now, independent of the services' rollback logic. */
  rollbackNow(): Promise<{ ok: boolean; detail: string }>;
}
