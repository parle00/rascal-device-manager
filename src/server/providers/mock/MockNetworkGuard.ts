import type { ApHealthState } from '@shared/types';
import { GUARD_MAX_ROLLBACK_ATTEMPTS, type GuardFailureRecord, type GuardRollbackOptions, type GuardRollbackResult, type GuardRollbackStep, type GuardTransaction, type INetworkGuard, type PendingGuardTransaction } from '../interfaces';
import type { MockAccessPointProvider } from './MockAccessPointProvider';
import type { MockEnvironment } from './MockEnvironment';
import type { MockWifiProvider } from './MockWifiProvider';

/** Same defaults as deploy/system/rascal-common.sh. */
export const GUARD_DRIFT_DEBOUNCE_MS = 60_000;
export const GUARD_RESTART_MIN_INTERVAL_MS = 120_000;
export const GUARD_RESTART_BACKOFF_MS = 600_000;
export const GUARD_MAX_QUICK_RESTARTS = 3;
/** helper.conf ROLLBACK_RETRY_INTERVAL: minimum gap between unverified rollback attempts. */
export const GUARD_ROLLBACK_RETRY_INTERVAL_MS = 120_000;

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
  private running: Promise<GuardRollbackResult> | null = null;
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

  async lastFailure(): Promise<GuardFailureRecord | null> {
    const f = this.env.failedTxn;
    if (!f || f.acked) return null;
    const { acked: _a, ...rec } = f;
    return rec;
  }

  async acknowledgeFailure(id: string): Promise<void> {
    const f = this.env.failedTxn;
    if (f && f.id === id) this.env.failedTxn = { ...f, acked: true };
  }

  async pending(): Promise<PendingGuardTransaction | null> {
    const t = this.env.txn;
    if (!t) return null;
    const { bootId, deadlineMono, attempts: _at, lastAttemptMono: _la, lastDetail: _ld, ...rest } = t;
    const fromPreviousBoot = bootId !== this.env.clock.bootId();
    const remainingSeconds = fromPreviousBoot ? 0 : Math.max(0, Math.ceil((deadlineMono - this.env.clock.monoNow()) / 1000));
    return { ...rest, remainingSeconds, fromPreviousBoot };
  }

  /** One timer tick. Skips the tick if the panel/helper holds the network lock (flock -n). */
  async check(): Promise<void> {
    if (this.env.networkLockHeld) return;
    const txn = await this.pending();
    if (txn) {
      if (!(txn.fromPreviousBoot || txn.remainingSeconds <= 0)) return; // belongs to the panel until its deadline
      await this.rollbackNow({ reason: 'guard' });
    }
    // Local-access supervision always runs (also after a failed / abandoned rollback).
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

  /** Like the real guard: an independent run with its own step reporting (rollback.status). */
  rollbackNow(options: GuardRollbackOptions = {}): Promise<GuardRollbackResult> {
    this.running ??= this.env.withNetworkLock(() => this.doRollback(options)).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** Terminal: close the transaction as FAILED, keep the record, stop rolling back. */
  private giveUp(txn: NonNullable<MockEnvironment['txn']>, reason: string): void {
    this.env.failedTxn = {
      id: txn.id,
      kind: txn.kind,
      attempts: txn.attempts ?? 0,
      failedAt: new Date().toISOString(),
      fromPreviousBoot: txn.bootId !== this.env.clock.bootId(),
      reason,
      acked: false,
    };
    this.env.txn = null;
    this.env.ap.channelOverride = null;
    this.env.log('rascal-network-guard', 'error', `transaction ${txn.kind} ${txn.id} closed as FAILED after ${txn.attempts ?? 0} rollback attempt(s): ${reason}`);
    this.env.mark('guard:give-up');
  }

  /**
   * Mirrors rascal_rollback (1.1.4): at most GUARD_MAX_ROLLBACK_ATTEMPTS unverified attempts
   * (spaced out), then terminal. After a reboot the interrupted connection no longer exists (it is
   * not disconnected again) and a healthy AP is not restarted — neither after a reboot nor on a
   * retry. A Wi-Fi manager that is not installed is never restarted.
   */
  private async doRollback(options: GuardRollbackOptions): Promise<GuardRollbackResult> {
    const txn = this.env.txn;
    if (!txn) return { ok: true, detail: 'No pending transaction', steps: [] };
    const attempts = txn.attempts ?? 0;
    if (attempts >= GUARD_MAX_ROLLBACK_ATTEMPTS) {
      this.giveUp(txn, `rollback not verified after ${attempts} attempt(s)${txn.lastDetail ? `: ${txn.lastDetail}` : ''}`);
      return { ok: false, detail: `gave up after ${attempts} attempt(s); record kept`, steps: [] };
    }
    const now = this.env.clock.monoNow();
    const previousBoot = txn.bootId !== this.env.clock.bootId();
    const spacing = GUARD_ROLLBACK_RETRY_INTERVAL_MS / this.env.speed;
    if (!previousBoot && txn.lastAttemptMono != null && now - txn.lastAttemptMono < spacing && options.reason !== 'manual') {
      return { ok: false, detail: 'previous attempt too recent; the guard retries automatically', steps: [] };
    }
    this.env.log('rascal-network-guard', 'warn', `Rolling back ${txn.kind} transaction ${txn.id} (attempt ${attempts + 1}/${GUARD_MAX_ROLLBACK_ATTEMPTS})`);
    this.env.mark('guard:rollback');
    const steps: GuardRollbackStep[] = [];
    const push = (id: string, status: GuardRollbackStep['status'], detail: string | null) => {
      steps.push({ id, status, durationMs: 0, detail });
      options.onProgress?.([...steps]);
    };
    const step = async (id: string, fn: () => Promise<string | null | void>): Promise<boolean> => {
      const t0 = this.env.clock.monoNow();
      steps.push({ id, status: 'running', durationMs: null, detail: null });
      options.onProgress?.([...steps]);
      const cur = steps[steps.length - 1]!;
      try {
        const detail = await fn();
        Object.assign(cur, { status: 'ok', detail: detail ?? null, durationMs: Math.round(this.env.clock.monoNow() - t0) });
        return true;
      } catch (err) {
        Object.assign(cur, { status: 'failed', detail: (err as Error).message, durationMs: Math.round(this.env.clock.monoNow() - t0) });
        return false;
      } finally {
        options.onProgress?.([...steps]);
      }
    };
    const healthBefore = await this.ap.getHealth();
    const mgr = this.env.wifiManager;
    let ok = true;
    if (txn.kind === 'wifi.connect') {
      if (previousBoot) push('wifi_disconnect', 'skipped', 'transaction from an earlier boot: the interrupted connection no longer exists');
      else if (mgr === 'none') push('wifi_disconnect', 'skipped', 'no wpa_supplicant control interface for wlan0');
      else ok = (await step('wifi_disconnect', () => this.wifi.abort())) && ok;
    }
    if (txn.kind === 'ap.config' && txn.apBackupId) {
      ok = (await step('ap_restore', () => this.ap.restore({ id: txn.apBackupId!, createdAt: '' }))) && ok;
    } else if (healthBefore.healthy && (previousBoot || attempts > 0)) {
      push('ap_channel', 'skipped', `access point healthy on channel ${healthBefore.radioChannel ?? '?'}; not interrupted`);
    } else if (txn.previousChannel && txn.previousBand) {
      // A previous channel that is no longer allowed (quarantine, regulatory) → the safe channel.
      const allowed = this.env.apChannelAllowed(txn.previousChannel, txn.previousBand);
      const target = allowed.ok ? { channel: txn.previousChannel, band: txn.previousBand } : this.env.safeChannel();
      ok =
        (await step('ap_channel', async () => {
          await this.ap.setChannel(target.channel, target.band, { override: true, ttlSeconds: 300 });
          return allowed.ok ? `channel ${target.channel}` : `previous channel ${txn.previousChannel} not allowed (${allowed.reason}); safe channel ${target.channel}`;
        })) && ok;
    }
    if (txn.kind === 'wifi.connect') {
      if (mgr === 'none') push('wifi_restore', 'skipped', 'no Wi-Fi manager found for wlan0 (configured service not installed); nothing restarted');
      else if (mgr === 'networkmanager') push('wifi_restore', 'skipped', 'NetworkManager manages wlan0; it reconnects on its own');
      else ok = (await step('wifi_restore', () => this.wifi.restoreFromBackup(txn.wifiBackupId, txn.previousSsid))) && ok;
    }
    const local = await step('local_access', async () => {
      await this.ap.ensureUp();
      const health = await this.ap.getHealth();
      if (!health.healthy) throw new Error(health.issues.join('; '));
      return `AP on channel ${health.radioChannel ?? '?'}`;
    });
    ok = ok && local;
    if (ok) {
      await this.ap.clearChannelOverride();
      this.env.txn = null;
      this.env.log('rascal-network-guard', 'info', 'Rollback completed and verified');
      return { ok: true, detail: 'Guard rollback completed and verified', steps };
    }
    const failed = steps.filter((s) => s.status === 'failed').map((s) => `${s.id}: ${s.detail}`).join('; ');
    const next = { ...txn, attempts: attempts + 1, lastAttemptMono: this.env.clock.monoNow(), lastDetail: failed };
    if (next.attempts >= GUARD_MAX_ROLLBACK_ATTEMPTS) {
      this.giveUp(next, `rollback not verified after ${next.attempts} attempt(s): ${failed}`);
      return { ok: false, detail: `${failed}; gave up after ${next.attempts} attempt(s) — record kept, local access protected`, steps };
    }
    this.env.txn = next;
    this.env.log('rascal-network-guard', 'error', `Rollback failed (attempt ${next.attempts}/${GUARD_MAX_ROLLBACK_ATTEMPTS}): ${failed}`);
    return { ok: false, detail: failed, steps };
  }
}
