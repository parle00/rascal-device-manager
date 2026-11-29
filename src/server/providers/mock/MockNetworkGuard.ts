import { isPast } from '../../utils/time';
import type { GuardTransaction, INetworkGuard } from '../interfaces';
import type { MockAccessPointProvider } from './MockAccessPointProvider';
import type { MockEnvironment } from './MockEnvironment';
import type { MockWifiProvider } from './MockWifiProvider';

/**
 * Simulates deploy/system/rascal-network-guard (a root systemd timer independent of the app):
 *  - if a transaction outlived its deadline → roll back (Wi-Fi config, AP channel/config)
 *  - otherwise keep the local AP healthy
 * The transaction is persisted, so it survives a simulated app crash.
 */
export class MockNetworkGuard implements INetworkGuard {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<{ ok: boolean; detail: string }> | null = null;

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
    this.env.txn = txn;
    this.env.mark(`guard:begin:${txn.kind}`);
  }

  async end(id: string): Promise<void> {
    if (this.env.txn?.id === id) this.env.txn = null;
  }

  async pending(): Promise<GuardTransaction | null> {
    return this.env.txn;
  }

  /** One timer tick of the guard. */
  async check(): Promise<void> {
    const txn = this.env.txn;
    if (txn) {
      if (isPast(txn.deadlineAt)) await this.rollbackNow();
      return; // an open transaction belongs to the app until its deadline
    }
    await this.ap.ensureUp();
  }

  rollbackNow(): Promise<{ ok: boolean; detail: string }> {
    this.running ??= this.doRollback().finally(() => {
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
        await this.ap.restore({ id: txn.apBackupId, createdAt: txn.deadlineAt });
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
