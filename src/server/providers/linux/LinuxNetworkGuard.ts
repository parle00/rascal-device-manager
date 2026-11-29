import type { AppConfig } from '../../config/env';
import fs from 'node:fs/promises';
import type { ICommandRunner } from '../../utils/commandRunner';
import { Coalescer } from '../../utils/coalesce';
import { Errors } from '../../utils/errors';
import type { Logger } from '../../utils/logger';
import type { GuardTransaction, INetworkGuard, PendingGuardTransaction } from '../interfaces';
import { parseGuardTxn } from './parsers';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** World-readable copy of the transaction state, maintained by the helper/guard (no secrets). */
export const TXN_STATUS_FILE = '/run/rascal-helper/transaction.status';

/**
 * Records network transactions in a root-owned file through the helper. The independent
 * rascal-network-guard timer rolls back any transaction whose deadline passed — even when this
 * Node.js process has crashed, hung or been stopped.
 */
export class LinuxNetworkGuard implements INetworkGuard {
  private readonly reads = new Coalescer();

  constructor(
    private readonly runner: ICommandRunner,
    private readonly config: AppConfig,
    private readonly logger: Logger,
  ) {}

  async initialize(): Promise<void> {}

  async dispose(): Promise<void> {}

  async begin(txn: GuardTransaction): Promise<void> {
    if (!this.config.linux.allowSystemChanges) throw Errors.systemChangesDisabled();
    if (!UUID.test(txn.id)) throw Errors.internal('Invalid transaction id');
    // Relative timeout: the helper stores boot id + monotonic deadline (immune to NTP jumps).
    await this.runner.helper('txn-begin', [
      txn.kind,
      txn.id,
      String(Math.ceil(txn.timeoutSeconds)),
      txn.wifiBackupId ?? '-',
      txn.apBackupId ?? '-',
      txn.previousChannel !== null ? String(txn.previousChannel) : '-',
      txn.previousBand ? (txn.previousBand === '5GHz' ? 'a' : 'g') : '-',
    ]);
    this.reads.invalidate();
  }

  async end(id: string): Promise<void> {
    await this.runner.helper('txn-end', [id], { check: false });
    this.reads.invalidate();
  }

  async pending(): Promise<PendingGuardTransaction | null> {
    // Read the status file directly (no sudo/PAM per poll). If it does not exist yet (e.g. right
    // after boot, /run is tmpfs) ask the helper once — it recreates the file.
    const out = await this.reads.run('txn', 1000, async () => {
      const file = await fs.readFile(TXN_STATUS_FILE, 'utf8').catch(() => null);
      if (file !== null) return file;
      return (await this.runner.helper('txn-status', [], { check: false })).stdout;
    });
    const rec = parseGuardTxn(out);
    if (!rec || (rec.kind !== 'wifi.connect' && rec.kind !== 'ap.config')) return null;
    return {
      id: rec.id,
      kind: rec.kind,
      remainingSeconds: rec.remainingSeconds,
      fromPreviousBoot: rec.fromPreviousBoot,
      wifiBackupId: rec.wifiBackupId,
      apBackupId: rec.apBackupId,
      previousChannel: rec.previousChannel,
      previousBand: rec.previousHwMode === 'a' ? '5GHz' : rec.previousHwMode === 'g' ? '2.4GHz' : null,
      previousSsid: null,
    };
  }

  async rollbackNow(): Promise<{ ok: boolean; detail: string }> {
    const res = await this.runner.helper('txn-rollback', [], { check: false, timeoutMs: 600_000 });
    this.reads.invalidate();
    const detail = (res.stderr || res.stdout).trim().split('\n').slice(-3).join(' ');
    if (res.exitCode !== 0) this.logger.error('Guard rollback failed', { exitCode: res.exitCode, detail });
    return { ok: res.exitCode === 0, detail: detail || (res.exitCode === 0 ? 'Guard rollback completed' : `exit ${res.exitCode}`) };
  }
}
