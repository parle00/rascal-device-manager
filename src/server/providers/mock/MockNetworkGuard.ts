import type { ApHealthState } from '@shared/types';
import type { GuardTransaction, INetworkGuard, PendingGuardTransaction } from '../interfaces';
import type { MockAccessPointProvider } from './MockAccessPointProvider';
import type { MockEnvironment } from './MockEnvironment';
import type { MockWifiProvider } from './MockWifiProvider';

/** Same defaults as deploy/system/rascal-common.sh. */
export const GUARD_DRIFT_DEBOUNCE_MS = 60_000;
export const GUARD_RESTART_MIN_INTERVAL_MS = 120_000;
export const GUARD_RESTART_BACKOFF_MS = 600_000;
export const GUARD_MAX_QUICK_RESTARTS = 3;

export interface MockGuardState {
  state: ApHealthState;
  detail: string;
  driftSinceMono: number | null;
  lastRestartMono: number | null;
  failedRecoveries: number;
}

/**
 * Simulates deploy/system/rascal-network-guard (root systemd timer, independent of the app):
 *  - a transaction past its monotonic deadline, or from an earlier boot → roll back
 *  - an open transaction within its deadline belongs to the panel → hands off
 *  - channel drift (hostapd config/state ≠ physical channel) → debounced config sync, never a restart
 *  - broken local access → recovery restart with rate limit + backoff (no restart loops)
 * The transaction is persisted (survives a simulated crash); all timing uses the monotonic clock.
 */
export class MockNetworkGuard implements INetworkGuard {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<{ ok: boolean; detail: string }> | null = null;
  readonly status: MockGuardState = { state: 'healthy', detail: '', driftSinceMono: null, lastRestartMono: null, failedRecoveries: 0 };

  constructor(
    private readonly env: MockEnvironment,
    private readonly wifi: MockWifiProvider,
    private readonly ap: MockAccessPointProvider,
  ) {}

  async initialize(): Promise<void> {
    this.timer = setInterval(() => void this.check().catch(() => undefined), Math.max(1000, Math.round(30_000 / this.env.speed)));
    this.timer.unref();
  }

  async dispose(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.running?.catch(() => undefined);
  }

  async begin(txn: GuardTransaction): Promise<void> {
    await this.env.withNetworkLock(async () => {
      const open = this.env.txn;
      if (open && open.id !== txn.id) throw new Error(`another transaction (${open.id}) is open`);
      const { timeoutSeconds, ...rest } = txn;
      this.env.txn = { ...rest, bootId: this.env.clock.bootId(), deadlineMono: this.env.clock.monoNow() + timeoutSeconds * 1000 };
      this.env.mark(`guard:begin:${txn.kind}`);
    });
  }

  async end(id: string): Promise<void> {
    if (this.env.txn?.id === id) this.env.txn = null;
  }

  async pending(): Promise<PendingGuardTransaction | null> {
    const t = this.env.txn;
    if (!t) return null;
    const { bootId, deadlineMono, ...rest } = t;
    const fromPreviousBoot = bootId !== this.env.clock.bootId();
    const remainingSeconds = fromPreviousBoot ? 0 : Math.max(0, Math.ceil((deadlineMono - this.env.clock.monoNow()) / 1000));
    return { ...rest, remainingSeconds, fromPreviousBoot };
  }

  /** One timer tick. Skips the tick if the panel/helper holds the network lock (flock -n). */
  async check(): Promise<void> {
    if (this.env.networkLockHeld) return;
    const txn = await this.pending();
    if (txn) {
      if (txn.fromPreviousBoot || txn.remainingSeconds <= 0) await this.rollbackNow();
      return; // an open transaction belongs to the panel until its deadline
    }
    await this.env.withNetworkLock(() => this.superviseLocalAccess());
  }

  private async superviseLocalAccess(): Promise<void> {
    const now = this.env.clock.monoNow();
    // Expired overrides must never influence a later AP start.
    const ov = this.env.ap.channelOverride;
    if (ov && ov.expiresMono <= now) this.env.ap.channelOverride = null;

    const health = await this.ap.getHealth();
    if (health.healthy) {
      this.status.failedRecoveries = 0;
      const drift = health.radioChannel !== null && health.configChannel !== health.radioChannel;
      if (!drift) {
        this.status.driftSinceMono = null;
        this.setState(health.warnings.length ? 'degraded' : 'healthy', health.warnings.join('; '));
        return;
      }
      // Debounce: transient mismatches during (re)association are normal.
      this.status.driftSinceMono ??= now;
      if (now - this.status.driftSinceMono >= GUARD_DRIFT_DEBOUNCE_MS) {
        await this.ap.syncChannelConfig();
        this.status.driftSinceMono = null;
        const after = await this.ap.getHealth();
        this.setState(after.state === 'degraded' ? 'degraded' : 'healthy', after.warnings.join('; '));
      } else {
        this.setState('degraded', health.warnings.join('; '));
      }
      return;
    }

    // Local access is broken: recover, but never in a tight loop.
    const last = this.status.lastRestartMono;
    const minGap = this.status.failedRecoveries >= GUARD_MAX_QUICK_RESTARTS ? GUARD_RESTART_BACKOFF_MS : GUARD_RESTART_MIN_INTERVAL_MS;
    if (last !== null && now - last < minGap) {
      this.setState('unhealthy', `${health.issues.join('; ')} (next recovery attempt delayed)`);
      return;
    }
    this.setState('recovering', health.issues.join('; '));
    this.status.lastRestartMono = now;
    await this.ap.ensureUp();
    const after = await this.ap.getHealth();
    if (after.healthy) {
      this.status.failedRecoveries = 0;
      this.setState('healthy', 'local access restored');
    } else {
      this.status.failedRecoveries++;
      this.setState('unhealthy', after.issues.join('; '));
    }
  }

  private setState(state: ApHealthState, detail: string): void {
    this.status.state = state;
    this.status.detail = detail;
  }

  rollbackNow(): Promise<{ ok: boolean; detail: string }> {
    this.running ??= this.env.withNetworkLock(() => this.doRollback()).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async doRollback(): Promise<{ ok: boolean; detail: string }> {
    const txn = this.env.txn;
    if (!txn) return { ok: true, detail: 'No pending transaction' };
    this.env.log('rascal-network-guard', 'warn', `Rolling back ${txn.kind} transaction ${txn.id}`);
    this.env.mark('guard:rollback');
    try {
      if (txn.kind === 'wifi.connect') await this.wifi.abort();
      if (txn.kind === 'ap.config' && txn.apBackupId) {
        await this.ap.restore({ id: txn.apBackupId, createdAt: '' });
      } else if (txn.previousChannel && txn.previousBand) {
        await this.ap.setChannel(txn.previousChannel, txn.previousBand, { override: true, ttlSeconds: 300 });
      }
      if (txn.kind === 'wifi.connect') await this.wifi.restoreFromBackup(txn.wifiBackupId, txn.previousSsid);
      await this.ap.ensureUp();
      const health = await this.ap.getHealth();
      if (!health.healthy) throw new Error(health.issues.join('; '));
      await this.ap.clearChannelOverride();
      this.env.txn = null;
      this.env.log('rascal-network-guard', 'info', 'Rollback completed and verified');
      return { ok: true, detail: 'Guard rollback completed' };
    } catch (err) {
      this.env.log('rascal-network-guard', 'error', `Rollback failed: ${(err as Error).message}`);
      return { ok: false, detail: (err as Error).message };
    }
  }
}
