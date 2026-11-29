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
} from '@shared/types';
import { bandFromFrequency, frequencyToChannel, isValidWpaPassphrase, signalLevelFromDbm, signalQualityFromDbm } from '@shared/network';
import type { AppConfig } from '../config/env';
import type { SavedNetwork, SecretType } from '../models';
import type { IWifiProvider, WifiCredential, WifiScanResult, WifiSnapshot } from '../providers/interfaces';
import type { SavedNetworkRepository } from '../repositories/SavedNetworkRepository';
import { TimeoutError, type KeyedLock, type TaskTracker } from '../utils/async';
import { deriveWpaPsk } from '../utils/crypto';
import type { EventBus } from '../utils/eventBus';
import { Errors } from '../utils/errors';
import type { Logger } from '../utils/logger';
import { nowIso } from '../utils/time';
import { NETWORK_LOCK, type AccessPointService } from './AccessPointService';
import { SYSTEM_ACTOR, type ActorContext, type AuditService } from './AuditService';
import type { ConnectivityService } from './ConnectivityService';
import type { OperationService } from './OperationService';

const UNSUPPORTED_SECURITY: WifiSecurity[] = ['wpa2-enterprise', 'wep'];
const DFS_CHANNELS = { min: 52, max: 144 };

/** Computes how joining a network on `channel` affects the AP (single radio, AP+STA). */
export function computeApImpact(channel: number, band: string, ap: { channel: number; band: ApBand }): ApChannelImpact {
  if (band === '6GHz') return 'unsupported';
  if (band === '5GHz' && channel >= DFS_CHANNELS.min && channel <= DFS_CHANNELS.max) return 'unsupported';
  if (band !== ap.band) return 'band-change';
  return channel === ap.channel ? 'none' : 'channel-change';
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
  target: { channel: number; band: ApBand } | null;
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
  ) {}

  async initialize(): Promise<void> {
    await this.provider.initialize();
    this.connectivity.start();
    if (this.config.network.autoConnectOnStartup) {
      // Fire and forget: startup must not block on radio operations.
      this.tasks.run(() => this.autoConnect().catch((err) => this.logger.warn('Auto-connect failed', { error: (err as Error).message })));
    }
  }

  // -------------------------------------------------------------------------
  // Status & scan
  // -------------------------------------------------------------------------

  async getStatus(): Promise<WifiStatusDto> {
    const link = await this.provider.getLink();
    const savedNet = link.ssid ? this.saved.findBySsid(link.ssid) : null;
    const active = this.operations.active('wifi.connect')[0] ?? this.operations.active('wifi.disconnect')[0];
    const channel = link.frequencyMhz ? frequencyToChannel(link.frequencyMhz) : null;
    return {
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
      internet: link.state === 'connected' ? this.connectivity.get() : { status: 'unavailable', checkedAt: null, latencyMs: null },
      activeOperationId: active?.id ?? null,
    };
  }

  async getNetworks(): Promise<WifiNetworksDto> {
    if (!this.scan.scannedAt && !this.scan.operationId && !this.lock.holder(NETWORK_LOCK)) {
      this.startScan(SYSTEM_ACTOR);
    }
    const [link, radio] = await Promise.all([this.provider.getLink(), this.ap.currentRadio()]);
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
      // While connected, the AP already sits on the STA's channel: joining that network has no impact.
      const impact = connected ? 'none' : computeApImpact(channel, band, radio);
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
        supported: !UNSUPPORTED_SECURITY.includes(r.security) && impact !== 'unsupported',
        connected,
        saved: !!savedNet,
        savedNetworkId: savedNet?.id ?? null,
        apChannelImpact: impact,
      };
    });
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
      const radio = await this.ap.currentRadio();
      if (computeApImpact(channel, band, radio) === 'unsupported') {
        throw Errors.notSupported(`Channel ${channel} (${band}) cannot be shared with the local access point (DFS/6 GHz). Use a 2.4 GHz or non-DFS 5 GHz network.`);
      }
      if (band !== '6GHz') target = { channel, band };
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
    };
  }

  async connect(req: WifiConnectRequest, actor: ActorContext): Promise<OperationStartedDto> {
    const plan = await this.buildPlan(req);
    const op = this.operations.create('wifi.connect', { ssid: plan.ssid, security: plan.security, hidden: plan.hidden, requestedBy: actor.actor });
    if (!this.lock.tryAcquire(NETWORK_LOCK, op.id)) {
      this.operations.finish(op.id, 'failed', { stage: 'connection_failed', message: 'Another network operation is in progress', errorCode: 'OPERATION_IN_PROGRESS' });
      throw Errors.operationInProgress(this.lock.holder(NETWORK_LOCK));
    }
    this.audit.record('wifi.connect.requested', actor, plan.ssid, { security: plan.security, hidden: plan.hidden });
    this.tasks.run(() => this.runConnect(op.id, plan, actor).finally(() => this.lock.release(NETWORK_LOCK, op.id)));
    return { operationId: op.id };
  }

  private async runConnect(opId: string, plan: ConnectPlan, actor: ActorContext): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new TimeoutError('Connection timed out')), this.config.network.connectTimeoutMs);
    let snapshot: WifiSnapshot | null = null;
    let previousRadio: { channel: number; band: ApBand } | null = null;
    const stage = (s: string, message?: string) => this.operations.update(opId, { stage: s, message: message ?? null });

    try {
      // 1. Back up the current state so it can be restored on failure.
      stage('backing_up', 'Saving the current configuration');
      snapshot = await this.provider.snapshot();
      previousRadio = await this.ap.currentRadio();
      this.operations.update(opId, { payload: { previousSsid: snapshot.ssid, previousRadio } });

      // 2. Single radio: move the AP to the target channel first. Local clients reconnect briefly.
      if (plan.target && (plan.target.channel !== previousRadio.channel || plan.target.band !== previousRadio.band)) {
        stage('aligning_channel', `Moving the local access point to channel ${plan.target.channel} (${plan.target.band}); local clients may briefly disconnect`);
        await this.ap.alignChannel(plan.target.channel, plan.target.band);
      }

      // 3. Associate, authenticate, obtain an address.
      const priority = plan.saved?.priority ?? this.saved.maxPriority() + 1;
      const outcome = await this.provider.connect(
        {
          ssid: plan.ssid,
          bssid: plan.bssid,
          security: plan.security,
          hidden: plan.hidden,
          credential: plan.credential,
          priority,
          autoConnect: plan.autoConnect,
          providerRef: plan.saved?.providerRef ?? null,
          persist: plan.save,
          signal: controller.signal,
        },
        (s, message) => stage(s, message),
      );

      if (!outcome.ok) {
        await this.failAndRollback(opId, plan, outcome.reason, outcome.message, snapshot, previousRadio, actor);
        return;
      }

      // 4. Make sure the AP actually matches the channel we ended up on.
      if (outcome.link.frequencyMhz) {
        const channel = frequencyToChannel(outcome.link.frequencyMhz);
        const band = bandFromFrequency(outcome.link.frequencyMhz);
        const radio = await this.ap.currentRadio();
        if (band !== '6GHz' && (radio.channel !== channel || radio.band !== band)) {
          stage('aligning_channel', `Aligning the local access point with channel ${channel}`);
          await this.ap.alignChannel(channel, band);
        }
      }

      // 5. Internet check is independent from the Wi-Fi link.
      stage('verifying_internet', 'Checking Internet access');
      const internet = await this.connectivity.refresh(outcome.link);

      let savedId: number | null = plan.saved?.id ?? null;
      if (plan.save) {
        const row = this.saved.upsert({
          ssid: plan.ssid,
          security: plan.security,
          hidden: plan.hidden,
          autoConnect: plan.autoConnect,
          secret: plan.secret.value,
          secretType: plan.secret.type,
          providerRef: outcome.providerRef,
          lastConnectedAt: nowIso(),
        });
        savedId = row.id;
      } else if (savedId) {
        this.saved.markConnected(savedId);
      }

      const withInternet = internet.status === 'available';
      const result: WifiConnectResultDto = {
        outcome: withInternet ? 'internet_available' : 'connected_without_internet',
        ssid: plan.ssid,
        ipAddress: outcome.link.ipAddress,
        savedNetworkId: savedId,
        rolledBack: false,
        restoredSsid: null,
      };
      this.operations.finish(opId, 'succeeded', {
        stage: withInternet ? 'connected' : 'connected_no_internet',
        message: withInternet ? `Connected to ${plan.ssid} with Internet access` : `Connected to ${plan.ssid}, but the Internet is not reachable`,
        result,
      });
      this.audit.record('wifi.connect.succeeded', actor, plan.ssid, { internet: internet.status });
      this.bus.publish('wifi.status.changed', { state: 'connected', ssid: plan.ssid });
    } catch (err) {
      const isTimeout = err instanceof TimeoutError || controller.signal.reason instanceof TimeoutError;
      const message = isTimeout ? 'The connection attempt timed out.' : `Connection failed: ${(err as Error).message}`;
      if (!isTimeout) this.logger.error('Wi-Fi connect error', { error: (err as Error).message });
      await this.failAndRollback(opId, plan, isTimeout ? 'timeout' : 'connection_failed', message, snapshot, previousRadio, actor);
    } finally {
      clearTimeout(timer);
    }
  }

  private async failAndRollback(
    opId: string,
    plan: ConnectPlan,
    reason: Exclude<WifiConnectOutcome, 'internet_available' | 'connected_without_internet'>,
    message: string,
    snapshot: WifiSnapshot | null,
    previousRadio: { channel: number; band: ApBand } | null,
    actor: ActorContext,
  ): Promise<void> {
    this.operations.update(opId, { stage: reason, message });
    this.operations.update(opId, { stage: 'rolling_back', message: 'Restoring the previous configuration' });
    let restoredSsid: string | null = null;
    try {
      if (snapshot) {
        await this.provider.restore(snapshot);
        restoredSsid = snapshot.ssid;
      }
      if (previousRadio) {
        const radio = await this.ap.currentRadio();
        if (radio.channel !== previousRadio.channel || radio.band !== previousRadio.band) {
          await this.ap.alignChannel(previousRadio.channel, previousRadio.band);
        }
      }
    } catch (err) {
      this.logger.error('Wi-Fi rollback failed', { error: (err as Error).message });
    }
    // Whatever happened, the local panel must stay reachable.
    await this.ap.ensureLocalAccess();
    void this.connectivity.refresh().catch(() => undefined);

    const result: WifiConnectResultDto = {
      outcome: reason,
      ssid: plan.ssid,
      ipAddress: null,
      savedNetworkId: plan.saved?.id ?? null,
      rolledBack: !!snapshot,
      restoredSsid,
    };
    // Keep the failure reason as the final stage so the UI can show it.
    this.operations.finish(opId, 'failed', { stage: reason, message, errorCode: reason.toUpperCase(), result });
    this.audit.record('wifi.connect.failed', actor, plan.ssid, { reason, restoredSsid });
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
    const radio = await this.ap.currentRadio();
    const inRange = candidates.find((c) => {
      const r = results.find((x) => x.ssid === c.ssid);
      if (!r && !c.hidden) return false;
      return !r || computeApImpact(frequencyToChannel(r.frequencyMhz), bandFromFrequency(r.frequencyMhz), radio) !== 'unsupported';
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
