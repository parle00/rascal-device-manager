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

/** One step of the guard's own rollback (as reported in /run/rascal-helper/rollback.status). */
export interface GuardRollbackStep {
  id: string;
  status: 'ok' | 'failed' | 'timeout' | 'skipped' | 'running';
  durationMs: number | null;
  detail: string | null;
}

export interface GuardRollbackResult {
  ok: boolean;
  detail: string;
  steps: GuardRollbackStep[];
  /** The guard rollback is still running in the background (the caller stopped waiting). */
  stillRunning?: boolean;
}

export interface GuardRollbackOptions {
  /** How long the caller waits for the result (the guard itself is not interrupted). */
  timeoutMs?: number;
  /** Short token logged by the guard, e.g. "connect-failed". */
  reason?: string;
  onProgress?: (steps: GuardRollbackStep[]) => void;
}

/** Max. rollback attempts before a transaction is closed as failed (helper.conf ROLLBACK_MAX_ATTEMPTS). */
export const GUARD_MAX_ROLLBACK_ATTEMPTS = 3;

/** A transaction closed as FAILED after the attempt limit (terminal; record kept on the device). */
export interface GuardFailureRecord {
  id: string;
  kind: string;
  attempts: number;
  failedAt: string | null;
  fromPreviousBoot: boolean;
  reason: string;
}

export interface INetworkGuard {
  initialize(): Promise<void>;
  dispose(): Promise<void>;
  begin(txn: GuardTransaction): Promise<void>;
  end(id: string): Promise<void>;
  pending(): Promise<PendingGuardTransaction | null>;
  /**
   * Runs the guard's own rollback now, independent of the services' rollback logic. On Linux it
   * runs as its own systemd unit (survives a panel crash/restart); the caller polls its progress.
   */
  rollbackNow(options?: GuardRollbackOptions): Promise<GuardRollbackResult>;
  /** The last terminal failure that has not been acknowledged yet. */
  lastFailure(): Promise<GuardFailureRecord | null>;
  /** Hide the terminal failure from the status (the record is kept). */
  acknowledgeFailure(id: string): Promise<void>;
}
