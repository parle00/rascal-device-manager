import type { AppConfig } from '../../config/env';
import fs from 'node:fs/promises';
import type { ICommandRunner } from '../../utils/commandRunner';
import { Coalescer } from '../../utils/coalesce';
import { Errors } from '../../utils/errors';
import type { Logger } from '../../utils/logger';
import type { GuardFailureRecord, GuardRollbackOptions, GuardRollbackResult, GuardRollbackStep, GuardTransaction, INetworkGuard, PendingGuardTransaction } from '../interfaces';
import { parseGuardFailure, parseGuardTxn, parseRollbackStatus } from './parsers';

/** Progress of the guard's rollback (root writes, world-readable, no secrets). */
export const ROLLBACK_STATUS_FILE = '/run/rascal-helper/rollback.status';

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

  /** Status file read directly (no sudo/PAM per poll); the helper recreates it if missing. */
  private statusText(): Promise<string> {
    return this.reads.run('txn', 1000, async () => {
      const file = await fs.readFile(TXN_STATUS_FILE, 'utf8').catch(() => null);
      if (file !== null) return file;
      return (await this.runner.helper('txn-status', [], { check: false })).stdout;
    });
  }

  async lastFailure(): Promise<GuardFailureRecord | null> {
    return parseGuardFailure(await this.statusText());
  }

  async acknowledgeFailure(id: string): Promise<void> {
    if (!UUID.test(id)) throw Errors.badRequest('Invalid id');
    await this.runner.helper('txn-failure-ack', [id], { timeoutMs: 15_000 });
    this.reads.invalidate();
  }

  async pending(): Promise<PendingGuardTransaction | null> {
    const out = await this.statusText();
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

  /**
   * Independent rollback: the helper starts the guard's rollback as a transient systemd unit
   * (`systemd-run`), so it keeps running even if this process dies or the request times out. The
   * progress is read from the world-readable status file — no long-running sudo call that could
   * hold the network lock after a timeout.
   */
  async rollbackNow(options: GuardRollbackOptions = {}): Promise<GuardRollbackResult> {
    const timeoutMs = options.timeoutMs ?? 600_000;
    const started = performance.now();
    const reason = /^[a-z0-9-]{1,32}$/.test(options.reason ?? '') ? options.reason! : 'panel';
    const req = await this.runner.helper('txn-rollback-request', [reason], { check: false, timeoutMs: 20_000 }).catch((e: Error) => ({ exitCode: -1, stdout: '', stderr: e.message }));
    this.reads.invalidate();
    if (req.exitCode !== 0) {
      if (/unknown command/.test(req.stderr)) return this.legacyRollback(timeoutMs); // helper from 1.1.2
      const detail = (req.stderr || req.stdout).trim().split('\n').pop() || `exit ${req.exitCode}`;
      this.logger.error('Guard rollback could not be started', { detail });
      return { ok: false, detail: `Guard rollback could not be started: ${detail}`, steps: [] };
    }
    const id = req.stdout.match(/^id=(\S+)$/m)?.[1] ?? null;
    if (!id || id === 'none') return { ok: true, detail: 'No pending transaction', steps: [] };

    let steps: GuardRollbackStep[] = [];
    let lastSeen = '';
    while (performance.now() - started < timeoutMs) {
      await new Promise((r) => setTimeout(r, 1000));
      const text = await fs.readFile(ROLLBACK_STATUS_FILE, 'utf8').catch(() => '');
      const st = parseRollbackStatus(text);
      if (st.id !== id) continue;
      steps = st.steps.map((x) => ({ id: x.id, status: x.status as GuardRollbackStep['status'], durationMs: x.ms, detail: x.detail }));
      if (text !== lastSeen) {
        lastSeen = text;
        options.onProgress?.(steps);
      }
      if (st.state === 'verified' || st.state === 'failed') {
        this.reads.invalidate();
        const ok = st.state === 'verified';
        if (!ok) this.logger.error('Guard rollback not verified', { detail: st.detail, steps });
        return { ok, detail: st.detail ?? (ok ? 'Guard rollback completed and verified' : 'Guard rollback not verified'), steps };
      }
    }
    return { ok: false, detail: 'The network guard is still rolling back in the background', steps, stillRunning: true };
  }

  /** 1.1.2 helper without txn-rollback-request: synchronous guard run (bounded by the helper deadline). */
  private async legacyRollback(timeoutMs: number): Promise<GuardRollbackResult> {
    const res = await this.runner.helper('txn-rollback', [], { check: false, timeoutMs }).catch((e: Error) => ({ exitCode: -1, stdout: '', stderr: e.message }));
    this.reads.invalidate();
    const detail = (res.stderr || res.stdout).trim().split('\n').slice(-3).join(' ');
    if (res.exitCode !== 0) this.logger.error('Guard rollback failed', { exitCode: res.exitCode, detail });
    return { ok: res.exitCode === 0, detail: detail || (res.exitCode === 0 ? 'Guard rollback completed' : `exit ${res.exitCode}`), steps: [] };
  }
}
