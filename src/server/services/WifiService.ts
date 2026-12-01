import type {
  ApBand,
  ApChannelImpact,
  OperationStartedDto,
  SavedNetworkDto,
  SavedNetworkUpdateRequest,
  WifiConnectOutcome,
  WifiConnectRequest,
  WifiConnectResultDto,
  WifiNetworkDto,
  WifiNetworksDto,
  WifiSecurity,
  WifiStatusDto,
  WifiBand,
  RadioCapabilitiesDto,
  RollbackStepDto,
} from '@shared/types';
import { bandFromFrequency, channelToFrequency, cidrOf, frequencyToChannel, isValidWpaPassphrase, signalLevelFromDbm, signalQualityFromDbm, subnetsOverlap } from '@shared/network';
import { assessChannel, looksLikeSameRouter } from './channelPolicy';
import type { AppConfig } from '../config/env';
import type { SavedNetwork, SecretType } from '../models';
import { ApStartFailure, type GuardRollbackStep, type INetworkGuard, type IWifiProvider, type WifiCredential, type WifiLinkInfo, type WifiScanResult, type WifiSnapshot } from '../providers/interfaces';
import type { SavedNetworkRepository } from '../repositories/SavedNetworkRepository';
import { TimeoutError, withTimeout, type KeyedLock, type TaskTracker } from '../utils/async';
import { deriveWpaPsk } from '../utils/crypto';
import type { EventBus } from '../utils/eventBus';
import { AppError, Errors } from '../utils/errors';
import type { Logger } from '../utils/logger';
import type { Clock } from '../utils/clock';
import { nowIso } from '../utils/time';
import type { ConnectBudgets } from '../config/env';
import { NETWORK_LOCK, type AccessPointService } from './AccessPointService';
import { SYSTEM_ACTOR, type ActorContext, type AuditService } from './AuditService';
import type { ConnectivityService } from './ConnectivityService';
import type { OperationService } from './OperationService';

const UNSUPPORTED_SECURITY: WifiSecurity[] = ['wpa2-enterprise', 'wep'];

/** Labels of the rollback steps (panel and independent guard). */
export const ROLLBACK_STEP_LABELS: Record<string, string> = {
  disconnect_target: 'Disconnect from the target network',
  restore_ap: 'Move the access point back',
  restore_wifi: 'Restore the previous Wi-Fi configuration',
  verify: 'Verify local access, Wi-Fi and channels',
  guard_rollback: 'Independent network guard rollback',
  verify_after_guard: 'Verify again after the guard',
  wifi_disconnect: 'Guard: disconnect the station',
  wifi_restore: 'Guard: restore the Wi-Fi configuration',
  ap_channel: 'Guard: access point channel',
  ap_start: 'Guard: access point start (AP-ENABLED)',
  ap_restore: 'Guard: restore the access point configuration',
  local_access: 'Guard: local access (address, DHCP)',
  wifi_reconnect: 'Guard: reconnect the previous network',
  guard_verify: 'Guard: final verification',
  later_recovery: 'Recovered later by the network guard',
};

/** Seconds a single panel rollback step may take before it is handed to the guard. */
const ROLLBACK_STEP_MAX_MS = 45_000;

/**
 * How joining a network on `channel` affects the AP. Decided from the radio's real capabilities
 * (iw phy / iw reg: disabled, No-IR, radar/DFS state, CAC, DFS offload, #channels) — there is no
 * static channel blacklist any more. See channelPolicy.ts.
 */
export function computeApImpact(channel: number, band: WifiBand, ap: { channel: number; band: ApBand }, caps: RadioCapabilitiesDto): ApChannelImpact {
  return assessChannel({ channel, band, frequencyMhz: channelToFrequency(channel, band) }, ap, caps).impact;
}

/**
 * Pure verification of a freshly joined link. An address that was present before the attempt
 * started (stale lease) is NOT proof of success.
 */
export function verifyConnectedLink(
  link: WifiLinkInfo,
  expect: { ssid: string; bssid?: string; allowedBssids: string[]; startedAtMono: number },
): string[] {
  const issues: string[] = [];
  if (link.state !== 'connected') issues.push(`station is ${link.state}`);
  if (link.ssid !== expect.ssid) issues.push(`associated with "${link.ssid ?? 'nothing'}" instead of "${expect.ssid}"`);
  if (expect.bssid && link.bssid && link.bssid !== expect.bssid && !expect.allowedBssids.includes(link.bssid)) {
    issues.push(`unexpected BSSID ${link.bssid}`);
  }
  if (!link.ipAddress) issues.push('no IPv4 address');
  else if (link.addressAcquiredMono === null || link.addressAcquiredMono < expect.startedAtMono) {
    issues.push(`address ${link.ipAddress} was not obtained during this connection (stale lease)`);
  }
  return issues;
}

interface RollbackContext {
  snapshot: WifiSnapshot | null;
  previousRadio: { channel: number; band: ApBand } | null;
  channelChanged: boolean;
  /** The guard transaction is still open (closed after a verified commit or rollback). */
  txnOpen: boolean;
}

interface ScanCache {
  results: WifiScanResult[];
  scannedAt: string | null;
  operationId: string | null;
}

interface ConnectPlan {
  ssid: string;
  bssid?: string;
  security: WifiSecurity;
  hidden: boolean;
  credential: WifiCredential;
  secret: { value: string | null; type: SecretType | null };
  save: boolean;
  autoConnect: boolean;
  saved: SavedNetwork | null;
  target: { channel: number; band: ApBand; cacMs: number; dfs: boolean } | null;
  priority: number;
}

/**
 * Orchestrates the external Wi-Fi (wlan0):
 *
 *   queued → backing_up → [aligning_channel] → connecting → authenticating → obtaining_ip
 *          → verifying_internet → connected | connected_no_internet
 *
 * Any failure (incorrect password, network unavailable, DHCP failure, timeout) triggers an
 * automatic rollback: the previous station configuration is restored, the AP is moved back to
 * its previous channel and local access is verified. Wi-Fi association and Internet
 * reachability are reported separately.
 */
export class WifiService {
  private scan: ScanCache = { results: [], scannedAt: null, operationId: null };

  constructor(
    private readonly provider: IWifiProvider,
    private readonly ap: AccessPointService,
    private readonly saved: SavedNetworkRepository,
    private readonly operations: OperationService,
    private readonly connectivity: ConnectivityService,
    private readonly lock: KeyedLock,
    private readonly audit: AuditService,
    private readonly bus: EventBus,
    private readonly config: AppConfig,
    private readonly logger: Logger,
    private readonly tasks: TaskTracker,
    private readonly guard: INetworkGuard,
    private readonly clock: Clock,
  ) {}

  /**
   * Stage budgets. In mock mode they are divided by MOCK_SPEED like every simulated delay,
   * so the simulation keeps real-world proportions (a 43 s handshake vs. a 60 s budget).
   */
  budgets(): ConnectBudgets {
    const b = this.config.network.budgets;
    const scale = this.config.deviceMode === 'mock' ? this.config.mock.speed : 1;
    const f = (ms: number) => Math.max(1, Math.round(ms / scale));
    return {
      apSwitchMs: f(b.apSwitchMs),
      associationMs: f(b.associationMs),
      authenticationMs: f(b.authenticationMs),
      dhcpMs: f(b.dhcpMs),
      internetMs: f(b.internetMs),
      rollbackMs: f(b.rollbackMs),
      totalMs: f(b.totalMs),
    };
  }

  /**
   * Guard deadline: always later than the app's own total + rollback budgets (never races them).
   * DFS: the forward switch and a rollback onto a DFS channel may each need a full CAC.
   */
  private guardTimeoutSeconds(extraCacMs = 0): number {
    const b = this.config.network.budgets; // real seconds: the guard runs on real time
    return Math.ceil((b.totalMs + b.rollbackMs + 2 * extraCacMs + this.config.linux.guardMarginMs) / 1000);
  }

  /** Scales a real-time duration like the other budgets (mock mode divides by MOCK_SPEED). */
  private scaled(ms: number): number {
    return this.config.deviceMode === 'mock' ? Math.max(1, Math.round(ms / this.config.mock.speed)) : ms;
  }

  private reconcileTimer: NodeJS.Timeout | null = null;

  async initialize(): Promise<void> {
    await this.provider.initialize();
    await this.recoverInterruptedTransaction();
    this.connectivity.start();
    this.reconcileTimer = setInterval(() => {
      this.reconcileNetworkState();
      void this.markLaterRecoveries().catch(() => undefined);
    }, Math.max(1000, this.scaled(30_000)));
    this.reconcileTimer.unref();
    if (this.config.network.autoConnectOnStartup) {
      // Fire and forget: startup must not block on radio operations.
      this.tasks.run(() => this.autoConnect().catch((err) => this.logger.warn('Auto-connect failed', { error: (err as Error).message })));
    }
  }

  stopReconciler(): void {
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
  }

  /**
   * Safety net keeping "network lock ⇔ running operation" consistent (field report: the UI kept
   * saying "Another network operation is in progress" after a successful connection):
   *  - lock held by an operation that is finished (or missing) → release it
   *  - a network operation still "running" that does not hold the lock → it is orphaned → interrupted
   * An AP change awaiting confirmation legitimately holds the lock and is left alone.
   */
  reconcileNetworkState(): string[] {
    const actions: string[] = [];
    const holder = this.lock.holder(NETWORK_LOCK);
    if (holder && /^[0-9a-f-]{36}$/i.test(holder)) {
      const op = this.operations.get(holder);
      if (!op || (op.status !== 'running' && op.status !== 'pending' && op.status !== 'awaiting_confirmation')) {
        this.lock.release(NETWORK_LOCK, holder);
        actions.push(`released lock of finished operation ${holder}`);
      }
    }
    const current = this.lock.holder(NETWORK_LOCK);
    for (const type of ['wifi.connect', 'wifi.disconnect', 'ap.config'] as const) {
      for (const op of this.operations.active(type)) {
        if (op.status !== 'running' || op.id === current) continue;
        this.operations.finish(op.id, 'interrupted', { message: 'The operation lost its network lock and was closed by the consistency check.', errorCode: 'INTERRUPTED' });
        actions.push(`closed orphaned operation ${op.id}`);
      }
    }
    if (actions.length) this.logger.warn('network state reconciled', { actions });
    return actions;
  }

  /**
   * A Wi-Fi transaction that is still open at startup belongs to a process that died mid-change.
   * Roll it back through the guard before anything else touches the radio.
   */
  private async recoverInterruptedTransaction(): Promise<void> {
    const txn = await this.guard.pending().catch(() => null);
    if (!txn || txn.kind !== 'wifi.connect') return;
    const owner = 'startup-recovery';
    if (!this.lock.tryAcquire(NETWORK_LOCK, owner)) return;
    try {
      this.logger.warn('Unfinished Wi-Fi transaction found at startup; rolling back', { id: txn.id });
      const result = await this.guard.rollbackNow({ reason: 'startup' });
      const health = await this.ap.verifyLocalAccess();
      this.audit.record(result.ok && health.healthy ? 'wifi.connect.recovered' : 'wifi.connect.recovery_failed', SYSTEM_ACTOR, txn.previousSsid, {
        detail: result.detail,
        localAccess: health.healthy,
      });
      const op = this.operations.get(txn.id);
      if (op && op.status === 'interrupted') {
        this.operations.update(op.id, {
          message: result.ok ? 'Interrupted by a restart; the previous configuration was restored by the network guard.' : `Interrupted by a restart; recovery failed: ${result.detail}`,
        });
      }
    } finally {
      this.lock.release(NETWORK_LOCK, owner);
    }
  }

  // -------------------------------------------------------------------------
  // Status & scan
  // -------------------------------------------------------------------------

  async getStatus(): Promise<WifiStatusDto> {
    const [link, txn, lastFailure] = await Promise.all([this.provider.getLink(), this.guard.pending().catch(() => null), this.guard.lastFailure().catch(() => null)]);
    const holder = this.lock.holder(NETWORK_LOCK);
    const holderIsOp = !!holder && /^[0-9a-f-]{36}$/i.test(holder);
    const savedNet = link.ssid ? this.saved.findBySsid(link.ssid) : null;
    const active = this.operations.active('wifi.connect')[0] ?? this.operations.active('wifi.disconnect')[0];
    const channel = link.frequencyMhz ? frequencyToChannel(link.frequencyMhz) : null;
    return {
      subnetConflict: link.state === 'connected' ? this.subnetConflict(link) : null,
      interface: this.provider.interfaceName,
      macAddress: link.macAddress,
      state: active?.type === 'wifi.connect' && link.state !== 'connected' ? 'connecting' : link.state,
      ssid: link.ssid,
      bssid: link.bssid,
      frequencyMhz: link.frequencyMhz,
      channel,
      band: link.frequencyMhz ? bandFromFrequency(link.frequencyMhz) : null,
      signalDbm: link.signalDbm,
      signalQuality: link.signalDbm !== null ? signalQualityFromDbm(link.signalDbm) : null,
      signalLevel: link.signalDbm !== null ? signalLevelFromDbm(link.signalDbm) : null,
      security: link.security,
      ipAddress: link.ipAddress,
      prefixLength: link.prefixLength,
      gateway: link.gateway,
      dnsServers: link.dnsServers,
      linkSpeedMbps: link.linkSpeedMbps,
      connectedSince: link.connectedSince,
      savedNetworkId: savedNet?.id ?? null,
      internet: this.connectivity.get(link),
      activeOperationId: active?.id ?? null,
      networkGuard: {
        pending: !!txn,
        kind: txn?.kind ?? null,
        deadlineAt: txn ? new Date(this.clock.wallNow() + txn.remainingSeconds * 1000).toISOString() : null,
        remainingSeconds: txn?.remainingSeconds ?? null,
        lastFailure,
      },
      networkLock: { held: !!holder, operationId: holderIsOp ? holder : null, kind: holder ? (holderIsOp ? 'operation' : 'recovery') : null },
    };
  }

  async getNetworks(): Promise<WifiNetworksDto> {
    if (!this.scan.scannedAt && !this.scan.operationId && !this.lock.holder(NETWORK_LOCK)) {
      this.startScan(SYSTEM_ACTOR);
    }
    const [link, radio, caps] = await Promise.all([this.provider.getLink(), this.ap.currentRadio(), this.ap.radioCapabilities()]);
    const savedList = this.saved.list();
    const savedBySsid = new Map(savedList.map((s) => [s.ssid, s]));

    // One entry per SSID (strongest BSS). Hidden BSSes are kept individually.
    const best = new Map<string, WifiScanResult>();
    for (const r of this.scan.results) {
      const key = r.ssid === '' ? `hidden:${r.bssid}` : `ssid:${r.ssid}`;
      const current = best.get(key);
      if (!current || r.signalDbm > current.signalDbm || (link.bssid === r.bssid && link.ssid === r.ssid)) best.set(key, r);
    }

    const networks: WifiNetworkDto[] = [...best.values()].map((r) => {
      const band = bandFromFrequency(r.frequencyMhz);
      const channel = frequencyToChannel(r.frequencyMhz);
      const savedNet = r.ssid ? savedBySsid.get(r.ssid) : undefined;
      const connected = link.state === 'connected' && !!r.ssid && link.ssid === r.ssid;
      const a = assessChannel({ channel, band, frequencyMhz: r.frequencyMhz }, radio, caps);
      // While connected, the AP already sits on the STA's channel: joining that network has no impact.
      const impact = connected ? 'none' : a.impact;
      const securityReason = UNSUPPORTED_SECURITY.includes(r.security) ? `${r.security === 'wep' ? 'WEP' : 'WPA2-Enterprise'} networks are not supported by this device.` : null;
      return {
        id: r.bssid,
        ssid: r.ssid,
        hidden: r.ssid === '',
        bssid: r.bssid,
        signalDbm: r.signalDbm,
        signalQuality: signalQualityFromDbm(r.signalDbm),
        signalLevel: signalLevelFromDbm(r.signalDbm),
        frequencyMhz: r.frequencyMhz,
        channel,
        band,
        security: r.security,
        secured: r.security !== 'open',
        supported: !securityReason && impact !== 'unsupported',
        connected,
        saved: !!savedNet,
        savedNetworkId: savedNet?.id ?? null,
        apChannelImpact: impact,
        dfs: a.dfs && impact !== 'unsupported' ? { cacSeconds: Math.round(a.cacMs / 1000) } : null,
        unsupportedReason: securityReason ?? (impact === 'unsupported' ? a.reason : null),
        alternatives: [],
      };
    });
    // For networks the device cannot join: suggest supported networks of the same router.
    for (const n of networks) {
      if (n.supported || n.hidden) continue;
      n.alternatives = networks
        .filter((o) => o.supported && !o.hidden && looksLikeSameRouter(n, o))
        .sort((x, y) => y.signalDbm - x.signalDbm)
        .slice(0, 3)
        .map((o) => o.id);
    }
    networks.sort((a, b) => Number(b.connected) - Number(a.connected) || b.signalDbm - a.signalDbm);

    return { networks, scannedAt: this.scan.scannedAt, scanning: !!this.scan.operationId, activeScanOperationId: this.scan.operationId };
  }

  startScan(actor: ActorContext): OperationStartedDto {
    if (this.scan.operationId) return { operationId: this.scan.operationId };
    const holder = this.lock.holder(NETWORK_LOCK);
    if (holder) throw Errors.operationInProgress(holder);

    const op = this.operations.create('wifi.scan', { requestedBy: actor.actor }, 'scanning');
    this.scan.operationId = op.id;
    this.tasks.run(async () => {
      try {
        const results = await this.provider.scan();
        this.scan = { results, scannedAt: nowIso(), operationId: null };
        this.operations.finish(op.id, 'succeeded', { stage: 'completed', result: { count: results.length } });
        this.bus.publish('wifi.scan.completed', { count: results.length, at: this.scan.scannedAt! });
      } catch (err) {
        this.scan.operationId = null;
        this.logger.warn('Wi-Fi scan failed', { error: (err as Error).message });
        this.operations.finish(op.id, 'failed', { stage: 'failed', message: (err as Error).message, errorCode: 'SCAN_FAILED' });
      }
    });
    return { operationId: op.id };
  }

  // -------------------------------------------------------------------------
  // Connect
  // -------------------------------------------------------------------------

  private async buildPlan(req: WifiConnectRequest): Promise<ConnectPlan> {
    let savedNet: SavedNetwork | null = null;
    if (req.savedNetworkId !== undefined) {
      savedNet = this.saved.findById(req.savedNetworkId);
      if (!savedNet) throw Errors.notFound('Saved network not found');
    } else {
      savedNet = this.saved.findBySsid(req.ssid);
    }

    const ssid = savedNet?.ssid ?? req.ssid;
    const scanned = this.scan.results.filter((r) => r.ssid === ssid).sort((a, b) => b.signalDbm - a.signalDbm)[0];
    const hidden = req.hidden ?? savedNet?.hidden ?? false;
    const security = req.security ?? scanned?.security ?? savedNet?.security;
    if (!security) {
      throw Errors.validation('Security type is required for networks that are not in the scan results', [{ path: 'security', message: 'Required' }]);
    }
    if (UNSUPPORTED_SECURITY.includes(security)) throw Errors.notSupported(`${security.toUpperCase()} networks are not supported by this device`);

    let target: ConnectPlan['target'] = null;
    if (scanned) {
      const band = bandFromFrequency(scanned.frequencyMhz);
      const channel = frequencyToChannel(scanned.frequencyMhz);
      // Fresh capabilities: the DFS state of a channel can change (radar → unavailable).
      const [radio, caps] = await Promise.all([this.ap.currentRadio(), this.ap.radioCapabilities(true)]);
      const a = assessChannel({ channel, band, frequencyMhz: scanned.frequencyMhz }, radio, caps);
      if (a.impact === 'unsupported') {
        const alternatives = this.scan.results
          .filter((r) => r.ssid && r.ssid !== ssid && looksLikeSameRouter({ ssid, bssid: scanned.bssid }, r))
          .filter((r) => assessChannel({ channel: frequencyToChannel(r.frequencyMhz), band: bandFromFrequency(r.frequencyMhz), frequencyMhz: r.frequencyMhz }, radio, caps).impact !== 'unsupported')
          .map((r) => ({ ssid: r.ssid, bssid: r.bssid, band: bandFromFrequency(r.frequencyMhz), channel: frequencyToChannel(r.frequencyMhz) }));
        throw new AppError(422, 'NOT_SUPPORTED', a.reason ?? `Channel ${channel} (${band}) cannot be used by this device.`, { channel, band, alternatives });
      }
      if (band !== '6GHz') target = { channel, band, cacMs: a.cacMs, dfs: a.dfs };
    }

    let credential: WifiCredential;
    let secret: ConnectPlan['secret'] = { value: null, type: null };
    const password = req.password;

    if (security === 'open') {
      credential = { kind: 'open' };
    } else if (password) {
      if (!isValidWpaPassphrase(password)) {
        throw Errors.validation('Wi-Fi password must be 8–63 printable ASCII characters', [{ path: 'password', message: '8–63 printable ASCII characters' }]);
      }
      if (security === 'wpa3-sae') {
        credential = { kind: 'passphrase', passphrase: password };
        secret = { value: password, type: 'passphrase' };
      } else {
        const pskHex = await deriveWpaPsk(password, ssid);
        credential = { kind: 'psk', pskHex, passphrase: password };
        secret = { value: pskHex, type: 'psk-hex' };
      }
    } else if (savedNet) {
      const stored = this.saved.getSecret(savedNet.id);
      if (stored.secret && stored.secretType === 'psk-hex') credential = { kind: 'psk', pskHex: stored.secret };
      else if (stored.secret && stored.secretType === 'passphrase') credential = { kind: 'passphrase', passphrase: stored.secret };
      else credential = { kind: 'stored' };
      secret = { value: stored.secret, type: stored.secretType };
    } else {
      throw Errors.validation('A password is required for this network', [{ path: 'password', message: 'Required' }]);
    }

    return {
      ssid,
      bssid: req.bssid,
      security,
      hidden,
      credential,
      secret,
      save: req.save ?? true,
      autoConnect: req.autoConnect ?? savedNet?.autoConnect ?? true,
      saved: savedNet,
      target,
      priority: savedNet?.priority ?? this.saved.maxPriority() + 1,
    };
  }

  async connect(req: WifiConnectRequest, actor: ActorContext): Promise<OperationStartedDto> {
    const plan = await this.buildPlan(req);
    const holder = this.lock.holder(NETWORK_LOCK);
    if (holder) throw Errors.operationInProgress(holder);
    const pendingTxn = await this.guard.pending().catch(() => null);
    if (pendingTxn) {
      throw Errors.conflict('A previous network change is still being recovered by the network guard. Retry the recovery or wait for it to finish.', {
        guardPending: true,
        remainingSeconds: pendingTxn.remainingSeconds,
      });
    }
    const op = this.operations.create('wifi.connect', { ssid: plan.ssid, security: plan.security, hidden: plan.hidden, requestedBy: actor.actor });
    if (!this.lock.tryAcquire(NETWORK_LOCK, op.id)) {
      this.operations.finish(op.id, 'failed', { stage: 'connection_failed', message: 'Another network operation is in progress', errorCode: 'OPERATION_IN_PROGRESS' });
      throw Errors.operationInProgress(this.lock.holder(NETWORK_LOCK));
    }
    this.audit.record('wifi.connect.requested', actor, plan.ssid, { security: plan.security, hidden: plan.hidden });
    this.tasks.run(() => this.runConnect(op.id, plan, actor).finally(() => this.lock.release(NETWORK_LOCK, op.id)));
    return { operationId: op.id };
  }

  /**
   * Connection flow (single radio, AP + STA on one channel):
   *
   *  backing_up          snapshot wlan0 (networks, priorities, enabled flags, config file) + AP radio;
   *                      open a guard transaction (independent rollback if this process dies)
   *  disconnecting       controlled wlan0 disconnect; auto-reconnect blocked; stale address flushed
   *  aligning_channel    move the AP to the target channel (explicit, expiring override)
   *  verifying_ap        broadcast + AP address + DHCP + real radio channel
   *  connecting…         join target (temporary entry, old saved entry untouched)
   *  verifying_connection SSID/BSSID match, fresh DHCP address, AP/STA real channels match
   *  verifying_internet  separate from Wi-Fi association
   *  committing          replace old entry, restore other networks' flags, save, close transaction
   */
  private async runConnect(opId: string, plan: ConnectPlan, actor: ActorContext): Promise<void> {
    const ctx: RollbackContext = { snapshot: null, previousRadio: null, channelChanged: false, txnOpen: false };
    const stage = (s: string, message?: string) => this.operations.update(opId, { stage: s, message: message ?? null });
    const budgets = this.budgets();
    const t0 = this.clock.monoNow();
    const since = () => Math.round(this.clock.monoNow() - t0);
    // Overall upper bound (monotonic: setTimeout is not affected by wall-clock changes).
    const controller = new AbortController();
    // DFS CAC is waiting time the regulator imposes: it extends the AP-switch and total budgets.
    const cacMs = plan.target?.cacMs ?? 0;
    budgets.apSwitchMs += this.scaled(cacMs);
    budgets.totalMs += this.scaled(cacMs);
    const totalTimer = setTimeout(() => controller.abort(new TimeoutError('total')), budgets.totalMs);
    const remainingTotal = () => Math.max(1, budgets.totalMs - since());
    const bounded = <T>(p: Promise<T>, ms: number, what: string) => withTimeout(p, Math.min(ms, remainingTotal()), what);
    const timing: Record<string, number> = {};

    try {
      // 1. Backup
      stage('backing_up', 'Saving the current Wi-Fi and access point configuration');
      ctx.snapshot = await this.provider.snapshot();
      ctx.previousRadio = await this.ap.currentRadio();
      await this.guard.begin({
        id: opId,
        kind: 'wifi.connect',
        timeoutSeconds: this.guardTimeoutSeconds(Math.max(cacMs, this.config.network.dfsMaxCacSeconds * 1000)),
        wifiBackupId: ctx.snapshot.configBackupId,
        apBackupId: null,
        previousChannel: ctx.previousRadio.channel,
        previousBand: ctx.previousRadio.band,
        previousSsid: ctx.snapshot.wasConnected ? ctx.snapshot.ssid : null,
      });
      ctx.txnOpen = true;
      this.operations.update(opId, { payload: { previousSsid: ctx.snapshot.ssid, previousRadio: ctx.previousRadio } });
      this.logger.info('connect: started', { ssid: plan.ssid, security: plan.security, previous: ctx.snapshot.ssid, apChannel: ctx.previousRadio.channel, target: plan.target, budgets });

      // 2. Controlled disconnect (always: also guarantees the old address cannot be reused)
      stage('disconnecting', ctx.snapshot.wasConnected ? `Disconnecting from ${ctx.snapshot.ssid}` : 'Preparing wlan0');
      await this.provider.suspend();
      timing.disconnectMs = since();

      // 3. Move the AP first (only if the channel/band really differs), then verify it
      const target = plan.target;
      if (target && (target.channel !== ctx.previousRadio.channel || target.band !== ctx.previousRadio.band)) {
        // Channel permissions can change at any time (country IE of a nearby router, radar,
        // quarantine): re-check them right before the switch, not only when the plan was made.
        const blocked = await this.channelBlockedNow(target);
        if (blocked) {
          await this.failAndRollback(opId, plan, 'channel_alignment_failed', `The access point may no longer use channel ${target.channel}: ${blocked}`, ctx, actor);
          return;
        }
        stage(
          'aligning_channel',
          target.cacMs > 0
            ? `Moving the local access point to DFS channel ${target.channel}: it must listen for radar for about ${Math.round(target.cacMs / 1000)} s before it may transmit. Devices on the local Wi-Fi will disconnect meanwhile and may need to rejoin "Rascal-Device".`
            : `Moving the local access point to channel ${target.channel} (${target.band}); local clients may briefly disconnect`,
        );
        ctx.channelChanged = true;
        const apStart = this.clock.monoNow();
        try {
          // Slightly longer than the helper's own deadline (apSwitch + COUNTRY_UPDATE + CAC + 30 s):
          // the helper stops itself first and releases the network lock cleanly.
          await bounded(this.ap.alignChannel(target.channel, target.band, cacMs), budgets.apSwitchMs + this.scaled(this.config.network.apCountryUpdateMs + 45_000), 'AP channel switch');
        } catch (err) {
          if (err instanceof TimeoutError) {
            await this.failAndRollback(opId, plan, 'channel_alignment_failed', `The access point did not finish moving to channel ${target.channel} within its budget.`, ctx, actor);
            return;
          }
          if (err instanceof ApStartFailure) {
            this.logger.warn('connect: AP start failed', { channel: target.channel, failure: err.failure, phase: err.details.phase ?? null, diagnostic: err.details.diagnostic ?? null });
            const dfsNote = target.dfs ? ' DFS for the access point is experimental; the channel was quarantined.' : '';
            await this.failAndRollback(opId, plan, 'channel_alignment_failed', `${err.message}${dfsNote}`, ctx, actor);
            return;
          }
          throw err;
        }
        stage('verifying_ap', 'Checking access point broadcast, address and DHCP');
        const check = await this.ap.verifyHealth(target.channel);
        timing.apSwitchMs = Math.round(this.clock.monoNow() - apStart);
        if (!check.ok) {
          const radar = target.dfs ? ' (DFS: radar detected or the channel availability check failed — the channel is now blocked)' : '';
          await this.failAndRollback(opId, plan, 'channel_alignment_failed', `The access point did not come up correctly on channel ${target.channel}${radar}: ${check.issues.join('; ')}`, ctx, actor);
          return;
        }
      } else if (target) {
        this.logger.info('connect: AP already on the target channel, no AP restart', { channel: target.channel, band: target.band });
      }

      // 4. Join the target network: association / authentication / DHCP have their own budgets
      const joinStart = this.clock.monoNow();
      const outcome = await this.provider.connect(
        {
          ssid: plan.ssid,
          bssid: plan.bssid,
          security: plan.security,
          hidden: plan.hidden,
          credential: plan.credential,
          priority: plan.priority,
          budgets: { associationMs: budgets.associationMs, authenticationMs: budgets.authenticationMs, dhcpMs: budgets.dhcpMs },
          signal: controller.signal,
        },
        (s, message) => stage(s, message),
      );
      timing.joinMs = Math.round(this.clock.monoNow() - joinStart);
      if (outcome.timings) this.operations.update(opId, { payload: { timings: { ...outcome.timings, states: outcome.timings.states.slice(-30) } } });
      if (!outcome.ok) {
        this.logger.warn('connect: join failed', { ssid: plan.ssid, reason: outcome.reason, phase: outcome.phase ?? null, ...timing, ...(outcome.timings ?? {}) });
        await this.failAndRollback(opId, plan, outcome.reason, outcome.message, ctx, actor);
        return;
      }

      // 5. Verify identity, fresh lease and channel compatibility
      stage('verifying_connection', 'Verifying network identity, DHCP lease and channel');
      const allowedBssids = this.scan.results.filter((r) => r.ssid === plan.ssid).map((r) => r.bssid);
      const linkIssues = verifyConnectedLink(outcome.link, { ssid: plan.ssid, bssid: plan.bssid, allowedBssids, startedAtMono: joinStart });
      if (linkIssues.length) {
        await this.failAndRollback(opId, plan, 'connection_failed', `Connection could not be verified: ${linkIssues.join('; ')}`, ctx, actor);
        return;
      }
      // The uplink must not use the access point's own subnet: two routes to the same network
      // would break local access (http://<AP address>) and the uplink at the same time.
      const conflict = this.subnetConflict(outcome.link);
      if (conflict) {
        this.logger.warn('connect: uplink subnet overlaps the AP network', { ssid: plan.ssid, ip: outcome.link.ipAddress, prefix: outcome.link.prefixLength, ap: this.apCidr() });
        await this.failAndRollback(opId, plan, 'subnet_conflict', `${conflict} The connection was undone so the panel stays reachable. Change the router's LAN subnet, or move the device's access point network (ap-network.conf) to a different subnet.`, ctx, actor);
        return;
      }
      // The upstream router's country IE may change the regulatory domain right after association
      // (observed: Kablonet announced CN → channel 100 disabled). Re-check the AP's permission.
      if (target && (target.band === '5GHz' || target.band === '2.4GHz')) {
        const blocked = await this.channelBlockedNow(target);
        if (blocked) {
          await this.failAndRollback(opId, plan, 'channel_alignment_failed', `After joining ${plan.ssid}, the access point may no longer use channel ${target.channel}: ${blocked}`, ctx, actor);
          return;
        }
      }
      const staFreq = outcome.link.frequencyMhz;
      if (staFreq) {
        const staChannel = frequencyToChannel(staFreq);
        const staBand = bandFromFrequency(staFreq);
        let check = await this.ap.verifyHealth(staChannel);
        if (!check.ok && staBand !== '6GHz' && check.health.radioChannel !== staChannel) {
          stage('aligning_channel', `The network uses channel ${staChannel}; re-aligning the access point`);
          ctx.channelChanged = true;
          await bounded(this.ap.alignChannel(staChannel, staBand), budgets.apSwitchMs, 'AP channel re-alignment');
          check = await this.ap.verifyHealth(staChannel);
        }
        if (!check.ok) {
          await this.failAndRollback(opId, plan, 'channel_alignment_failed', `Access point and Wi-Fi channels are not compatible: ${check.issues.join('; ')}`, ctx, actor);
          return;
        }
      }

      // 6. Internet (independent from Wi-Fi association; a slow probe is not a failure)
      stage('verifying_internet', 'Checking Internet access');
      const internet = await withTimeout(this.connectivity.refresh(outcome.link), budgets.internetMs, 'internet check').catch(() => ({
        status: 'unknown' as const,
        checkedAt: nowIso(),
        latencyMs: null,
      }));

      // 7. Commit
      stage('committing', 'Saving the new configuration');
      const { providerRef } = await this.provider.commit(outcome.session, { priority: plan.priority, autoConnect: plan.autoConnect, persist: plan.save }, ctx.snapshot);
      let savedId: number | null = plan.saved?.id ?? null;
      if (plan.save) {
        savedId = this.saved.upsert({
          ssid: plan.ssid,
          security: plan.security,
          hidden: plan.hidden,
          autoConnect: plan.autoConnect,
          secret: plan.secret.value,
          secretType: plan.secret.type,
          providerRef,
          lastConnectedAt: nowIso(),
        }).id;
      } else if (savedId) {
        this.saved.markConnected(savedId);
      }
      // wlan0 is now associated on the AP's channel: normal start-up logic picks it up again.
      await this.ap.clearChannelOverride();
      await this.guard.end(opId);
      ctx.txnOpen = false;
      clearTimeout(totalTimer);
      this.logger.info('connect: succeeded', { ssid: plan.ssid, internet: internet.status, totalMs: since(), ...timing, ...(outcome.timings ?? {}), states: undefined });

      const withInternet = internet.status === 'available';
      const result: WifiConnectResultDto = {
        outcome: withInternet ? 'internet_available' : 'connected_without_internet',
        ssid: plan.ssid,
        ipAddress: outcome.link.ipAddress,
        savedNetworkId: savedId,
        rolledBack: false,
        rollbackVerified: false,
        rollbackIssues: [],
        localAccessVerified: true,
        restoredSsid: null,
      };
      this.operations.finish(opId, 'succeeded', {
        stage: withInternet ? 'connected' : 'connected_no_internet',
        message: withInternet ? `Connected to ${plan.ssid} with Internet access` : `Connected to ${plan.ssid}, but the Internet is not reachable`,
        result,
      });
      this.audit.record('wifi.connect.succeeded', actor, plan.ssid, { internet: internet.status, totalMs: since() });
      this.bus.publish('wifi.status.changed', { state: 'connected', ssid: plan.ssid });
    } catch (err) {
      const isTotal = controller.signal.reason instanceof TimeoutError;
      const isTimeout = isTotal || err instanceof TimeoutError;
      const message = isTotal
        ? `The whole connection exceeded its ${Math.round(this.config.network.budgets.totalMs / 1000)} s limit.`
        : isTimeout
          ? `Timed out: ${(err as Error).message}`
          : `Connection failed: ${(err as Error).message}`;
      this.logger.warn('connect: aborted', { ssid: plan.ssid, error: (err as Error).message, total: isTotal, totalMs: since(), ...timing });
      await this.failAndRollback(opId, plan, isTimeout ? 'timeout' : 'connection_failed', message, ctx, actor);
    } finally {
      clearTimeout(totalTimer);
    }
  }

  private apCidr(): string {
    return cidrOf(this.config.network.apAddress, this.config.network.apPrefixLength);
  }

  /** Explanation when the station's IPv4 network overlaps the AP network, else null. */
  subnetConflict(link: Pick<WifiLinkInfo, 'ipAddress' | 'prefixLength' | 'ssid'>): string | null {
    if (!link.ipAddress || !link.prefixLength) return null;
    const ap = { ip: this.config.network.apAddress, prefixLength: this.config.network.apPrefixLength };
    if (!subnetsOverlap({ ip: link.ipAddress, prefixLength: link.prefixLength }, ap)) return null;
    return `The Wi-Fi network${link.ssid ? ` "${link.ssid}"` : ''} assigned ${link.ipAddress}/${link.prefixLength}, which overlaps the device's access point network ${this.apCidr()}.`;
  }

  /**
   * Current (fresh) permission of the AP to use the target channel. Returns the reason when it
   * is not allowed any more, null when it is. With independent radios nothing is blocked.
   */
  private async channelBlockedNow(target: { channel: number; band: ApBand }): Promise<string | null> {
    const caps = await this.ap.radioCapabilities(true).catch(() => null);
    if (!caps || caps.mode === 'dual' || caps.maxConcurrentChannels > 1) return null;
    const ch = caps.channels.find((c) => c.channel === target.channel && c.band === target.band);
    if (!ch) return `channel ${target.channel} is not offered by the radio any more`;
    if (ch.apAllowed) return null;
    const note = caps.regulatory?.note ? ` ${caps.regulatory.note}` : '';
    return `${ch.apReason ?? 'not allowed'}${note}`;
  }

  /**
   * Rollback with verification, bounded by its own budget. Every step is recorded with its REAL
   * outcome (ok / failed / timeout / skipped) and published while it runs:
   *   disconnect target → move the AP back → restore the Wi-Fi configuration → verify.
   * The first step that fails or times out hands the rest over to the independent network guard
   * (its own systemd unit, own lock handling, own verification) instead of piling up more helper
   * calls; the remaining panel steps are reported as skipped. Everything is verified again after
   * the guard. A rollback that cannot be verified is reported as ROLLBACK_FAILED; the guard
   * transaction stays open and the guard keeps retrying ("recovered later" is shown when it does).
   */
  private async failAndRollback(
    opId: string,
    plan: ConnectPlan,
    reason: Exclude<WifiConnectOutcome, 'internet_available' | 'connected_without_internet'>,
    message: string,
    ctx: RollbackContext,
    actor: ActorContext,
  ): Promise<void> {
    const budgets = this.budgets();
    const caps = await this.ap.radioCapabilities(true).catch(() => null);
    // Rolling back onto a DFS channel whose availability expired needs another CAC.
    const prevCh = ctx.previousRadio ? caps?.channels.find((c) => c.channel === ctx.previousRadio!.channel && c.band === ctx.previousRadio!.band) : undefined;
    if (prevCh?.radar && prevCh.dfsState !== 'available') budgets.rollbackMs += this.scaled(prevCh.cacMs ?? 60_000);
    const r0 = this.clock.monoNow();
    const left = () => Math.max(1, budgets.rollbackMs - (this.clock.monoNow() - r0));
    const issues: string[] = [];
    const steps: RollbackStepDto[] = [];
    const publish = () => this.operations.update(opId, { result: { ...this.partialResult(plan, reason), rollbackSteps: steps.map((x) => ({ ...x })) } });
    const update = (s: string, m: string) => this.operations.update(opId, { stage: s, message: m });
    let handOver = false;

    const skip = (id: string, detail: string) => {
      steps.push({ id, label: ROLLBACK_STEP_LABELS[id] ?? id, status: 'skipped', detail, durationMs: null, source: 'panel' });
      publish();
    };
    /** Runs one panel step; a failure or timeout hands the remaining work to the guard. */
    const step = async (id: string, fn: () => Promise<string | void>, maxMs = ROLLBACK_STEP_MAX_MS): Promise<boolean> => {
      if (handOver) {
        skip(id, 'Handed over to the independent network guard');
        return false;
      }
      const entry: RollbackStepDto = { id, label: ROLLBACK_STEP_LABELS[id] ?? id, status: 'running', detail: null, durationMs: null, source: 'panel' };
      steps.push(entry);
      publish();
      const t0 = this.clock.monoNow();
      try {
        const detail = await withTimeout(fn(), Math.min(left(), this.scaled(maxMs)), `${entry.label} timed out`);
        Object.assign(entry, { status: 'ok', detail: detail || null });
        return true;
      } catch (err) {
        const timeout = err instanceof TimeoutError || (err as { kind?: string }).kind === 'timeout';
        Object.assign(entry, { status: timeout ? 'timeout' : 'failed', detail: (err as Error).message });
        issues.push(`${entry.label}: ${(err as Error).message}`);
        this.logger.error(`Rollback step ${timeout ? 'timed out' : 'failed'}: ${id}`, { error: (err as Error).message });
        handOver = ctx.txnOpen;
        return false;
      } finally {
        entry.durationMs = Math.round(this.clock.monoNow() - t0);
        publish();
      }
    };

    update(reason, message);
    update('rolling_back', 'Disconnecting from the target network');
    if (ctx.snapshot) await step('disconnect_target', () => this.provider.abort(), 20_000);

    const prev = ctx.previousRadio;
    if (prev) {
      const radio = await this.ap.currentRadio().catch(() => null);
      const health = await this.ap.getHealth().catch(() => null);
      if (radio && radio.channel === prev.channel && radio.band === prev.band && health?.broadcasting) {
        // No AP restart when the radio is still where it was before and broadcasting.
        skip('restore_ap', `The access point is still on channel ${prev.channel}`);
      } else if (prevCh && !prevCh.apAllowed) {
        // The previous channel is not allowed any more (quarantine / regulatory): only the guard's
        // safe-channel logic may choose another one.
        skip('restore_ap', `Previous channel ${prev.channel} is not allowed any more (${prevCh.apReason ?? 'not allowed'}); the guard picks the last verified safe channel`);
        handOver = ctx.txnOpen;
      } else {
        update('restoring_ap', `Moving the access point back to channel ${prev.channel}`);
        await step(
          'restore_ap',
          async () => {
            await this.ap.alignChannel(prev.channel, prev.band, prevCh?.radar && prevCh.dfsState !== 'available' ? (prevCh.cacMs ?? 60_000) : 0);
            return `Channel ${prev.channel}`;
          },
          budgets.apSwitchMs + this.config.network.apCountryUpdateMs + (prevCh?.cacMs ?? 0),
        );
      }
    }
    if (ctx.snapshot) {
      const snap = ctx.snapshot;
      update('restoring_wifi', snap.wasConnected ? `Restoring the connection to ${snap.ssid}` : 'Restoring the previous Wi-Fi configuration');
      await step('restore_wifi', async () => {
        await this.provider.restore(snap);
        return snap.wasConnected ? `Reconnecting to ${snap.ssid}` : 'Previous configuration restored';
      });
    }

    const verify = async (): Promise<{ problems: string[]; localOk: boolean }> => {
      const problems: string[] = [];
      if (ctx.snapshot) {
        // Re-association can be as slow as the original attempt: give it the join budgets.
        const waitMs = Math.min(left(), budgets.associationMs + budgets.authenticationMs + budgets.dhcpMs);
        const wifi = await this.provider.verifyRestored(ctx.snapshot, plan.ssid, waitMs).catch((e: Error) => ({ ok: false, detail: e.message }));
        if (!wifi.ok) problems.push(`Wi-Fi: ${wifi.detail}`);
      }
      const health = await this.ap.verifyLocalAccess();
      problems.push(...health.issues.map((i) => `local access: ${i}`));
      // Channel consistency: with a restored station connection the AP must share its real
      // channel; without one, the AP must be back on its previous channel (or the safe channel
      // when the previous one is not allowed any more).
      const link = ctx.snapshot?.wasConnected ? await this.provider.getLink().catch(() => null) : null;
      const prevAllowed = !prevCh || prevCh.apAllowed;
      const expected = link?.state === 'connected' && link.frequencyMhz ? frequencyToChannel(link.frequencyMhz) : prevAllowed ? (prev?.channel ?? null) : null;
      if (expected !== null && health.radioChannel !== null && health.radioChannel !== expected) {
        problems.push(`AP radio is on channel ${health.radioChannel}, expected ${expected}`);
      }
      return { problems, localOk: health.healthy };
    };

    let check: { problems: string[]; localOk: boolean } = { problems: [], localOk: false };
    if (!handOver) {
      update('verifying_rollback', 'Verifying access point address, DHCP, Wi-Fi state and channels');
      const t0 = this.clock.monoNow();
      check = await verify();
      steps.push({
        id: 'verify',
        label: ROLLBACK_STEP_LABELS.verify!,
        status: check.problems.length ? 'failed' : 'ok',
        detail: check.problems.length ? check.problems.join('; ') : null,
        durationMs: Math.round(this.clock.monoNow() - t0),
        source: 'panel',
      });
      publish();
    } else {
      skip('verify', 'Handed over to the independent network guard');
    }
    let verified = issues.length === 0 && !handOver && check.problems.length === 0;

    if (!verified && ctx.txnOpen) {
      update('guard_rollback', 'Rollback incomplete; running the independent network guard');
      const g0 = this.clock.monoNow();
      const guardEntry: RollbackStepDto = { id: 'guard_rollback', label: ROLLBACK_STEP_LABELS.guard_rollback!, status: 'running', detail: null, durationMs: null, source: 'guard' };
      steps.push(guardEntry);
      const guardSteps: RollbackStepDto[] = [];
      const toDto = (gs: GuardRollbackStep[]) =>
        gs.map((g) => ({ id: g.id, label: ROLLBACK_STEP_LABELS[g.id] ?? `Guard: ${g.id.replace(/_/g, ' ')}`, status: g.status, detail: g.detail, durationMs: g.durationMs, source: 'guard' as const }));
      const syncGuard = (gs: GuardRollbackStep[]) => {
        guardSteps.splice(0, guardSteps.length, ...toDto(gs));
        steps.splice(steps.indexOf(guardEntry) + 1, steps.length, ...guardSteps);
        publish();
      };
      publish();
      const guard = await this.guard.rollbackNow({ timeoutMs: Math.max(this.scaled(60_000), left()), reason: 'connect-failed', onProgress: syncGuard });
      syncGuard(guard.steps);
      Object.assign(guardEntry, {
        status: guard.ok ? 'ok' : guard.stillRunning ? 'timeout' : 'failed',
        detail: guard.detail,
        durationMs: Math.round(this.clock.monoNow() - g0),
      });
      if (!guard.ok) issues.push(`guard: ${guard.detail}`);
      const v0 = this.clock.monoNow();
      check = await verify();
      steps.push({
        id: 'verify_after_guard',
        label: ROLLBACK_STEP_LABELS.verify_after_guard!,
        status: check.problems.length ? 'failed' : 'ok',
        detail: check.problems.length ? check.problems.join('; ') : null,
        durationMs: Math.round(this.clock.monoNow() - v0),
        source: 'panel',
      });
      publish();
      verified = guard.ok && check.problems.length === 0;
      if (verified) ctx.txnOpen = false; // the guard closed the transaction
    }
    const allIssues = verified ? [] : [...issues, ...check.problems];

    if (verified) {
      await this.ap.clearChannelOverride().catch(() => undefined);
      if (ctx.txnOpen) await this.guard.end(opId).catch(() => undefined);
    }
    void this.connectivity.refresh().catch(() => undefined);
    this.logger.info('rollback: finished', {
      ssid: plan.ssid,
      reason,
      verified,
      rollbackMs: Math.round(this.clock.monoNow() - r0),
      issues: allIssues,
      steps: steps.map((x) => `${x.id}:${x.status}`),
    });

    const restoredSsid = verified && ctx.snapshot?.wasConnected ? ctx.snapshot.ssid : null;
    const result: WifiConnectResultDto = {
      outcome: reason,
      ssid: plan.ssid,
      ipAddress: null,
      savedNetworkId: plan.saved?.id ?? null,
      rolledBack: verified && !!ctx.snapshot,
      rollbackVerified: verified,
      rollbackIssues: allIssues,
      localAccessVerified: check.localOk,
      restoredSsid,
      rollbackSteps: steps,
      recoveredLater: null,
    };
    this.operations.finish(opId, 'failed', {
      stage: reason,
      message: verified ? message : `${message} The rollback could not be verified (${allIssues.join('; ')}). The network guard will keep retrying.`,
      errorCode: verified ? reason.toUpperCase() : 'ROLLBACK_FAILED',
      result,
    });
    this.audit.record(verified ? 'wifi.connect.failed' : 'wifi.connect.rollback_failed', actor, plan.ssid, { reason, restoredSsid, issues: allIssues });
    // "No external Wi-Fi before" is a valid rollback result. If the station later joins a network
    // on its own (auto-connect), that is tracked separately.
    if (verified && ctx.snapshot && !ctx.snapshot.wasConnected) this.watchPostRollbackAutoConnect(plan.ssid);
  }

  private partialResult(plan: ConnectPlan, reason: WifiConnectOutcome): WifiConnectResultDto {
    return {
      outcome: reason,
      ssid: plan.ssid,
      ipAddress: null,
      savedNetworkId: plan.saved?.id ?? null,
      rolledBack: false,
      rollbackVerified: false,
      rollbackIssues: [],
      localAccessVerified: false,
      restoredSsid: null,
      recoveredLater: null,
    };
  }

  /**
   * An unverified rollback that the independent guard completed later: once the transaction is
   * closed and local access is healthy, the failed operation is annotated ("recovered later") so
   * the UI does not keep showing a broken state.
   */
  async markLaterRecoveries(): Promise<number> {
    const candidates = this.operations
      .recent(20)
      .filter((o) => o.type === 'wifi.connect' && o.status === 'failed' && o.errorCode === 'ROLLBACK_FAILED')
      .filter((o) => !(o.result as WifiConnectResultDto | null)?.recoveredLater);
    if (!candidates.length) return 0;
    const pending = await this.guard.pending().catch(() => undefined);
    if (pending === undefined) return 0;
    const health = await this.ap.getHealth().catch(() => null);
    let n = 0;
    for (const op of candidates) {
      if (pending && pending.id === op.id) continue; // still open: the guard keeps trying
      if (!health?.healthy) continue;
      const prev = (op.result as WifiConnectResultDto | null) ?? this.partialResult({ ssid: '', saved: null } as unknown as ConnectPlan, 'connection_failed');
      const at = nowIso();
      const detail = `The network guard completed the rollback; local access verified (access point on channel ${health.radioChannel ?? '?'}).`;
      this.operations.update(op.id, {
        result: {
          ...prev,
          localAccessVerified: true,
          recoveredLater: { at, detail },
          rollbackSteps: [...(prev.rollbackSteps ?? []), { id: 'later_recovery', label: ROLLBACK_STEP_LABELS.later_recovery!, status: 'recovered', detail, durationMs: null, source: 'guard' }],
        },
      });
      this.audit.record('wifi.connect.recovered_later', SYSTEM_ACTOR, prev.ssid, { operationId: op.id });
      n++;
    }
    return n;
  }

  private watchPostRollbackAutoConnect(failedSsid: string): void {
    const budgets = this.budgets();
    const until = this.clock.monoNow() + budgets.associationMs + budgets.authenticationMs + budgets.dhcpMs;
    const step = Math.max(20, Math.round(budgets.dhcpMs / 6));
    this.tasks.run(async () => {
      while (this.clock.monoNow() < until) {
        await new Promise((r) => setTimeout(r, step));
        const link = await this.provider.getLink().catch(() => null);
        if (link?.state !== 'connected') continue;
        const health = await this.ap.getHealth().catch(() => null);
        const staChannel = link.frequencyMhz ? frequencyToChannel(link.frequencyMhz) : null;
        this.audit.record('wifi.autoconnect.after_rollback', SYSTEM_ACTOR, link.ssid, {
          failedSsid,
          staChannel,
          apRadioChannel: health?.radioChannel ?? null,
          channelsConsistent: staChannel !== null && health?.radioChannel === staChannel,
        });
        this.bus.publish('wifi.status.changed', { state: 'connected', ssid: link.ssid });
        return;
      }
    });
  }

  /** Manual trigger for the independent rollback when a previous rollback could not be verified. */
  async recoverNow(actor: ActorContext): Promise<{ ok: boolean; detail: string; localAccess: boolean }> {
    const holder = this.lock.holder(NETWORK_LOCK);
    if (holder) throw Errors.operationInProgress(holder);
    const owner = 'manual-recovery';
    this.lock.tryAcquire(NETWORK_LOCK, owner);
    try {
      const pending = await this.guard.pending();
      if (!pending) return { ok: true, detail: 'No pending recovery', localAccess: (await this.ap.verifyLocalAccess()).healthy };
      const result = await this.guard.rollbackNow({ reason: 'manual' });
      const health = await this.ap.verifyLocalAccess();
      this.audit.record(result.ok ? 'network.recovery.succeeded' : 'network.recovery.failed', actor, null, { detail: result.detail, steps: result.steps.map((x) => `${x.id}:${x.status}`) });
      if (result.ok) await this.markLaterRecoveries().catch(() => 0);
      return { ok: result.ok, detail: result.detail, localAccess: health.healthy };
    } finally {
      this.lock.release(NETWORK_LOCK, owner);
    }
  }

  /** Acknowledge a terminal rollback failure (hides it; the record stays on the device). */
  async acknowledgeGuardFailure(id: string, actor: ActorContext): Promise<void> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw Errors.validation('Invalid id');
    await this.guard.acknowledgeFailure(id);
    this.audit.record('network.recovery.failure_acknowledged', actor, null, { id });
  }

  async disconnect(actor: ActorContext): Promise<OperationStartedDto> {
    const op = this.operations.create('wifi.disconnect', { requestedBy: actor.actor }, 'disconnecting');
    if (!this.lock.tryAcquire(NETWORK_LOCK, op.id)) {
      this.operations.finish(op.id, 'failed', { stage: 'failed', message: 'Another network operation is in progress', errorCode: 'OPERATION_IN_PROGRESS' });
      throw Errors.operationInProgress(this.lock.holder(NETWORK_LOCK));
    }
    this.tasks.run(async () => {
      try {
        const link = await this.provider.getLink();
        await this.provider.disconnect();
        this.connectivity.reset();
        await this.ap.ensureLocalAccess();
        this.operations.finish(op.id, 'succeeded', { stage: 'disconnected', message: link.ssid ? `Disconnected from ${link.ssid}` : 'Disconnected' });
        this.audit.record('wifi.disconnected', actor, link.ssid);
        this.bus.publish('wifi.status.changed', { state: 'disconnected', ssid: null });
      } catch (err) {
        this.operations.finish(op.id, 'failed', { stage: 'failed', message: (err as Error).message, errorCode: 'DISCONNECT_FAILED' });
      } finally {
        this.lock.release(NETWORK_LOCK, op.id);
      }
    });
    return { operationId: op.id };
  }

  /** Startup: join the highest-priority saved network that is in range. */
  async autoConnect(): Promise<void> {
    const link = await this.provider.getLink();
    if (link.state !== 'disconnected') {
      void this.connectivity.refresh(link);
      return;
    }
    const candidates = this.saved.list().filter((s) => s.autoConnect);
    if (!candidates.length) return;
    const results = await this.provider.scan();
    this.scan = { results, scannedAt: nowIso(), operationId: null };
    const [radio, caps] = await Promise.all([this.ap.currentRadio(), this.ap.radioCapabilities()]);
    const inRange = candidates.find((c) => {
      const r = results.find((x) => x.ssid === c.ssid);
      if (!r && !c.hidden) return false;
      return !r || computeApImpact(frequencyToChannel(r.frequencyMhz), bandFromFrequency(r.frequencyMhz), radio, caps) !== 'unsupported';
    });
    if (!inRange) return;
    this.logger.info(`Auto-connecting to saved network "${inRange.ssid}"`);
    await this.connect({ ssid: inRange.ssid, savedNetworkId: inRange.id }, SYSTEM_ACTOR);
  }

  // -------------------------------------------------------------------------
  // Saved networks
  // -------------------------------------------------------------------------

  async listSaved(): Promise<SavedNetworkDto[]> {
    const link = await this.provider.getLink();
    return this.saved.list().map((s) => {
      const seen = this.scan.results.filter((r) => r.ssid === s.ssid).sort((a, b) => b.signalDbm - a.signalDbm)[0];
      return {
        id: s.id,
        ssid: s.ssid,
        security: s.security,
        hidden: s.hidden,
        autoConnect: s.autoConnect,
        priority: s.priority,
        lastConnectedAt: s.lastConnectedAt,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        inRange: !!seen,
        connected: link.state === 'connected' && link.ssid === s.ssid,
        signalLevel: seen ? signalLevelFromDbm(seen.signalDbm) : null,
      };
    });
  }

  async updateSaved(id: number, patch: SavedNetworkUpdateRequest, actor: ActorContext): Promise<SavedNetworkDto> {
    const net = this.saved.findById(id);
    if (!net) throw Errors.notFound('Saved network not found');
    if (patch.autoConnect !== undefined && patch.autoConnect !== net.autoConnect) {
      await this.provider.setAutoConnect(net.ssid, net.providerRef, patch.autoConnect);
    }
    this.saved.update(id, patch);
    if (patch.priority !== undefined) {
      this.saved.normalizePriorities(id);
      // Push the normalised priorities to the provider so its ordering matches ours.
      for (const s of this.saved.list()) await this.provider.setPriority(s.ssid, s.providerRef, s.priority);
    }
    this.audit.record('wifi.saved.updated', actor, net.ssid, { ...patch });
    const dto = (await this.listSaved()).find((s) => s.id === id);
    if (!dto) throw Errors.notFound('Saved network not found');
    return dto;
  }

  async forgetSaved(id: number, actor: ActorContext): Promise<void> {
    const net = this.saved.findById(id);
    if (!net) throw Errors.notFound('Saved network not found');
    const holder = this.lock.holder(NETWORK_LOCK);
    if (holder) throw Errors.operationInProgress(holder);

    const link = await this.provider.getLink();
    if (link.state === 'connected' && link.ssid === net.ssid) {
      await this.provider.disconnect();
      this.connectivity.reset();
      await this.ap.ensureLocalAccess();
    }
    await this.provider.forget(net.ssid, net.providerRef);
    this.saved.delete(id);
    this.saved.normalizePriorities();
    this.audit.record('wifi.saved.forgotten', actor, net.ssid);
  }
}
