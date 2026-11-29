import type {
  AccessPointConfigDto,
  AccessPointConfigUpdateRequest,
  AccessPointStatusDto,
  ApBand,
  ApHealthDto,
  RadioCapabilitiesDto,
  ApConfigChangeResultDto,
  ConnectedClientDto,
  PendingApChangeDto,
} from '@shared/types';
import type { ValidationIssueDto } from '@shared/api';
import {
  AP_CHANNELS_24,
  AP_CHANNELS_5,
  broadcastAddress,
  channelToFrequency,
  ipToInt,
  isValidWpaPassphrase,
  networkAddress,
  sameSubnet,
} from '@shared/network';
import type { AppConfig } from '../config/env';
import type { ApConfig } from '../models';
import type { ApBackup, IAccessPointProvider, INetworkGuard, IWifiProvider } from '../providers/interfaces';
import type { KeyedLock, TaskTracker } from '../utils/async';
import type { EventBus } from '../utils/eventBus';
import { Errors } from '../utils/errors';
import type { Logger } from '../utils/logger';
import type { Clock } from '../utils/clock';
import { isoIn } from '../utils/time';
import { SYSTEM_ACTOR, type ActorContext, type AuditService } from './AuditService';
import type { OperationService } from './OperationService';

export const NETWORK_LOCK = 'network';

/** Fields whose change can disconnect clients from the local AP → require confirmation. */
const DISRUPTIVE_FIELDS = ['ssid', 'password', 'security', 'channel', 'band', 'ipAddress', 'subnetMask'];

interface ApOperationPayload extends Record<string, unknown> {
  changedFields: string[];
  backup: ApBackup | null;
}

export function validateApConfig(c: ApConfig): ValidationIssueDto[] {
  const issues: ValidationIssueDto[] = [];
  if (!sameSubnet(c.ipAddress, c.dhcpStart, c.subnetMask)) issues.push({ path: 'dhcpStart', message: 'DHCP start must be in the AP subnet' });
  if (!sameSubnet(c.ipAddress, c.dhcpEnd, c.subnetMask)) issues.push({ path: 'dhcpEnd', message: 'DHCP end must be in the AP subnet' });
  if (ipToInt(c.dhcpStart) > ipToInt(c.dhcpEnd)) issues.push({ path: 'dhcpEnd', message: 'DHCP end must not be lower than DHCP start' });
  const ip = ipToInt(c.ipAddress);
  if (ip >= ipToInt(c.dhcpStart) && ip <= ipToInt(c.dhcpEnd)) issues.push({ path: 'ipAddress', message: 'The AP address must be outside the DHCP range' });
  for (const field of ['ipAddress', 'dhcpStart', 'dhcpEnd'] as const) {
    if (c[field] === networkAddress(c.ipAddress, c.subnetMask) || c[field] === broadcastAddress(c.ipAddress, c.subnetMask)) {
      issues.push({ path: field, message: 'Network and broadcast addresses cannot be used' });
    }
  }
  const channels: readonly number[] = c.band === '5GHz' ? AP_CHANNELS_5 : AP_CHANNELS_24;
  if (!channels.includes(c.channel)) issues.push({ path: 'channel', message: `Channel ${c.channel} is not valid for ${c.band}` });
  if (c.security !== 'open' && c.passphrase !== null && !isValidWpaPassphrase(c.passphrase)) {
    issues.push({ path: 'password', message: 'Password must be 8–63 printable ASCII characters' });
  }
  return issues;
}

/**
 * Local access point management with a commit/confirm safety net:
 *
 *  1. back up the current configuration (provider/helper)
 *  2. apply and restart the AP
 *  3. if the AP does not come back → automatic rollback
 *  4. for disruptive changes, wait for the user to reconnect and confirm within
 *     AP_CONFIRM_TIMEOUT_SECONDS; otherwise roll back automatically
 *
 * The pending state is persisted, so a crash/restart during the window still rolls back.
 */
export class AccessPointService {
  private confirmTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly provider: IAccessPointProvider,
    private readonly wifi: IWifiProvider,
    private readonly operations: OperationService,
    private readonly lock: KeyedLock,
    private readonly audit: AuditService,
    private readonly bus: EventBus,
    private readonly config: AppConfig,
    private readonly logger: Logger,
    private readonly tasks: TaskTracker,
    private readonly guard: INetworkGuard,
    private readonly clock: Clock,
  ) {}

  async initialize(): Promise<void> {
    await this.provider.initialize();
    await this.recoverGuardTransaction();
    for (const op of this.operations.active('ap.config')) {
      if (op.status !== 'awaiting_confirmation') continue;
      // Monotonic + boot id: a reboot or an NTP jump can't stretch or skip the window.
      const remaining = this.operations.remainingMs(op) ?? 0;
      if (remaining <= 0) {
        this.logger.warn('Pending AP change expired (or the device rebooted) while the service was down; rolling back', { id: op.id });
        await this.rollback(op.id, 'Confirmation window expired during restart', SYSTEM_ACTOR);
      } else if (this.lock.tryAcquire(NETWORK_LOCK, op.id)) {
        this.scheduleConfirmTimeout(op.id, remaining);
      }
    }
    await this.ensureLocalAccess();
  }

  /**
   * An AP transaction left behind by a crash: if its operation is still legitimately waiting for
   * confirmation the normal timer handles it; otherwise the guard restores the backup now.
   */
  private async recoverGuardTransaction(): Promise<void> {
    const txn = await this.guard.pending().catch(() => null);
    if (!txn || txn.kind !== 'ap.config') return;
    const op = this.operations.get(txn.id);
    if (!txn.fromPreviousBoot && op?.status === 'awaiting_confirmation' && (this.operations.remainingMs(op) ?? 0) > 0) return;
    this.logger.warn('Unfinished access point transaction found at startup; rolling back', { id: txn.id });
    const result = await this.guard.rollbackNow();
    this.audit.record(result.ok ? 'ap.config.recovered' : 'ap.config.recovery_failed', SYSTEM_ACTOR, null, { detail: result.detail });
    if (op && op.status === 'awaiting_confirmation') {
      this.operations.finish(op.id, result.ok ? 'rolled_back' : 'failed', {
        stage: result.ok ? 'rolled_back' : 'rollback_failed',
        message: result.ok ? 'Rolled back by the network guard after a restart' : `Recovery failed: ${result.detail}`,
        errorCode: result.ok ? 'ROLLED_BACK' : 'ROLLBACK_FAILED',
        deadlineInMs: null,
      });
    }
  }

  stop(): void {
    if (this.confirmTimer) clearTimeout(this.confirmTimer);
  }

  getHealth(): Promise<ApHealthDto> {
    return this.provider.getHealth();
  }

  /**
   * "Restore local access": checks broadcast + AP address + DHCP together, recovers if needed
   * and returns the health *after* recovery. Never throws.
   */
  async verifyLocalAccess(): Promise<ApHealthDto> {
    try {
      let health = await this.provider.getHealth();
      // Only hard failures trigger recovery. A stale hostapd channel ("degraded") never restarts a
      // working AP; the network guard syncs the configuration after a debounce period.
      if (!health.healthy) {
        this.logger.warn('Local access point unhealthy, recovering', { issues: health.issues });
        await this.provider.ensureUp();
        health = await this.provider.getHealth();
      }
      if (!health.healthy) this.logger.error('Local access could not be restored', { issues: health.issues });
      return health;
    } catch (err) {
      this.logger.error('Failed to verify local access', { error: (err as Error).message });
      return {
        state: 'unhealthy',
        healthy: false,
        serviceActive: false,
        broadcasting: false,
        ipAssigned: false,
        dhcpActive: false,
        hostapdChannel: null,
        radioChannel: null,
        configChannel: null,
        issues: [`Health check failed: ${(err as Error).message}`],
        warnings: [],
        checkedAt: new Date().toISOString(),
      };
    }
  }

  async ensureLocalAccess(): Promise<void> {
    await this.verifyLocalAccess();
  }

  private toConfigDto(c: ApConfig): AccessPointConfigDto {
    return {
      interface: this.provider.interfaceName,
      ssid: c.ssid,
      security: c.security,
      hasPassword: c.security !== 'open',
      ipAddress: c.ipAddress,
      subnetMask: c.subnetMask,
      dhcpStart: c.dhcpStart,
      dhcpEnd: c.dhcpEnd,
      channel: c.channel,
      band: c.band,
      frequencyMhz: channelToFrequency(c.channel, c.band),
      countryCode: c.countryCode,
    };
  }

  async getConfig(): Promise<AccessPointConfigDto> {
    return this.toConfigDto(await this.provider.getConfig());
  }

  pendingChange(): PendingApChangeDto | null {
    const op = this.operations.active('ap.config').find((o) => o.status === 'awaiting_confirmation');
    if (!op || !op.deadlineAt) return null;
    return {
      operationId: op.id,
      deadlineAt: op.deadlineAt,
      remainingSeconds: Math.ceil((this.operations.remainingMs(op) ?? 0) / 1000),
      changedFields: (op.payload as ApOperationPayload).changedFields ?? [],
    };
  }

  async getStatus(): Promise<AccessPointStatusDto> {
    const [config, status, link, health] = await Promise.all([this.provider.getConfig(), this.provider.getStatus(), this.wifi.getLink(), this.provider.getHealth()]);
    return {
      interface: this.provider.interfaceName,
      state: status.state === 'active' && !health.healthy ? 'degraded' : status.state,
      ssid: config.ssid,
      channel: health.radioChannel ?? status.channel ?? config.channel,
      frequencyMhz: status.frequencyMhz,
      band: status.band,
      security: config.security,
      ipAddress: config.ipAddress,
      macAddress: status.macAddress,
      clientCount: status.clientCount,
      uptimeSeconds: status.uptimeSeconds,
      channelLockedBySta: link.state === 'connected',
      capabilities: this.provider.capabilities(),
      pendingChange: this.pendingChange(),
      health,
    };
  }

  getClients(): Promise<ConnectedClientDto[]> {
    return this.provider.getClients();
  }

  /** The channel the radio is really on (iw), not just what hostapd's config says. */
  async currentRadio(): Promise<{ channel: number; band: ApBand }> {
    const [config, status] = await Promise.all([this.provider.getConfig(), this.provider.getStatus()]);
    const channel = status.channel || config.channel;
    return { channel, band: status.band ?? (channel > 14 ? '5GHz' : '2.4GHz') };
  }

  /**
   * Used by WifiService (which already holds the network lock). Writes an explicit, expiring
   * channel override so the AP start-up script does not override the requested channel.
   */
  async alignChannel(channel: number, band: ApBand, cacMs = 0): Promise<void> {
    // Override TTL covers a DFS CAC as well, so the start-up script keeps honouring the request.
    await this.provider.setChannel(channel, band, { override: true, ttlSeconds: 600 + Math.ceil(cacMs / 1000), cacMs });
    this.bus.publish('ap.state.changed', { state: 'active' });
  }

  /** AP healthy AND physically on the expected channel. */
  async verifyHealth(expectedChannel: number): Promise<{ ok: boolean; health: ApHealthDto; issues: string[] }> {
    const health = await this.provider.getHealth();
    const issues = [...health.issues];
    if (health.radioChannel !== null && health.radioChannel !== expectedChannel) {
      issues.push(`AP radio is on channel ${health.radioChannel}, expected ${expectedChannel}`);
    }
    return { ok: issues.length === 0, health, issues };
  }

  radioCapabilities(fresh = false): Promise<RadioCapabilitiesDto> {
    return this.provider.getRadioCapabilities(fresh);
  }

  clearChannelOverride(): Promise<void> {
    return this.provider.clearChannelOverride();
  }

  /** Manually lift a DFS quarantine (audited). Never touches regulatory or radar settings. */
  async clearDfsQuarantine(channel: number | 'all', actor: ActorContext): Promise<void> {
    if (channel !== 'all' && (!Number.isInteger(channel) || channel < 36 || channel > 165)) throw Errors.validation('Invalid channel');
    const holder = this.lock.holder(NETWORK_LOCK);
    if (holder) throw Errors.operationInProgress(holder);
    await this.provider.clearDfsQuarantine(channel);
    this.audit.record('ap.dfs.quarantine_cleared', actor, null, { channel });
  }

  listDiagnostics(): Promise<{ name: string; sizeBytes: number | null }[]> {
    return this.provider.listDiagnostics();
  }

  async readDiagnostic(name: string, actor: ActorContext): Promise<string> {
    if (!/^[0-9]{8}T[0-9]{6}-[a-z0-9_-]{1,40}\.txt$/.test(name)) throw Errors.validation('Invalid diagnostic name');
    const text = await this.provider.readDiagnostic(name);
    this.audit.record('ap.diagnostics.read', actor, null, { name });
    return text;
  }

  async collectDiagnostics(actor: ActorContext): Promise<{ name: string | null }> {
    const name = await this.provider.collectDiagnostics('manual');
    this.audit.record('ap.diagnostics.collected', actor, null, { name });
    return { name };
  }

  async updateConfig(req: AccessPointConfigUpdateRequest, actor: ActorContext): Promise<ApConfigChangeResultDto> {
    if (this.pendingChange()) throw Errors.conflict('A previous access point change is waiting for confirmation. Confirm or revert it first.');

    const current = await this.provider.getConfig();
    const caps = this.provider.capabilities();
    const next: ApConfig = {
      ...current,
      ssid: req.ssid ?? current.ssid,
      security: req.security ?? current.security,
      ipAddress: req.ipAddress ?? current.ipAddress,
      subnetMask: req.subnetMask ?? current.subnetMask,
      dhcpStart: req.dhcpStart ?? current.dhcpStart,
      dhcpEnd: req.dhcpEnd ?? current.dhcpEnd,
      channel: req.channel ?? current.channel,
      band: req.band ?? current.band,
      passphrase: req.password !== undefined && req.password !== '' ? req.password : current.passphrase,
    };
    if (next.security === 'open') next.passphrase = null;

    const changed: string[] = [];
    for (const key of ['ssid', 'security', 'ipAddress', 'subnetMask', 'dhcpStart', 'dhcpEnd', 'channel', 'band'] as const) {
      if (next[key] !== current[key]) changed.push(key);
    }
    if (req.password && next.security !== 'open') changed.push('password');
    if (!changed.length) throw Errors.badRequest('No changes to apply');

    const denied = changed.filter(
      (f) =>
        (f === 'ssid' && !caps.canChangeSsid) ||
        (f === 'password' && !caps.canChangePassword) ||
        (f === 'security' && !caps.canChangeSecurity) ||
        ((f === 'channel' || f === 'band') && !caps.canChangeChannel) ||
        (['ipAddress', 'subnetMask', 'dhcpStart', 'dhcpEnd'].includes(f) && !caps.canChangeNetwork),
    );
    if (denied.length) throw Errors.notSupported(`These settings cannot be changed on this device: ${denied.join(', ')}`);

    if (next.security !== 'open' && current.security === 'open' && !req.password) {
      throw Errors.validation('A password is required when enabling security', [{ path: 'password', message: 'Required when security is enabled' }]);
    }
    const issues = validateApConfig(next);
    if (issues.length) throw Errors.validation('The access point configuration is invalid', issues);

    if (changed.some((f) => f === 'channel' || f === 'band')) {
      const link = await this.wifi.getLink();
      if (link.state === 'connected') {
        throw Errors.conflict('The channel is locked while the external Wi-Fi is connected (single radio). Disconnect wlan0 first.');
      }
    }

    const requiresConfirmation = changed.some((f) => DISRUPTIVE_FIELDS.includes(f));
    const op = this.operations.create('ap.config', { changedFields: changed, backup: null } satisfies ApOperationPayload, 'backing_up');
    if (!this.lock.tryAcquire(NETWORK_LOCK, op.id)) {
      this.operations.finish(op.id, 'failed', { stage: 'failed', message: 'Another network operation is in progress', errorCode: 'OPERATION_IN_PROGRESS' });
      throw Errors.operationInProgress(this.lock.holder(NETWORK_LOCK));
    }

    this.audit.record('ap.config.change_requested', actor, current.ssid, { changedFields: changed });
    const deadlineAt = requiresConfirmation ? isoIn(this.config.network.apConfirmTimeoutMs) : null;
    this.tasks.run(() => this.runApply(op.id, next, changed, requiresConfirmation, actor));
    return { operationId: op.id, requiresConfirmation, deadlineAt, changedFields: changed };
  }

  private async runApply(opId: string, next: ApConfig, changed: string[], requiresConfirmation: boolean, actor: ActorContext): Promise<void> {
    let backup: ApBackup | null = null;
    try {
      backup = await this.provider.backup();
      const radio = await this.currentRadio();
      // Recorded outside the app: if we crash from here on, the guard restores the backup.
      const window = requiresConfirmation ? this.config.network.apConfirmTimeoutMs : 120_000;
      await this.guard.begin({
        id: opId,
        kind: 'ap.config',
        timeoutSeconds: Math.ceil((window + this.config.linux.guardMarginMs) / 1000),
        wifiBackupId: null,
        apBackupId: backup.id,
        previousChannel: radio.channel,
        previousBand: radio.band,
        previousSsid: null,
      });
      this.operations.update(opId, { stage: 'applying', payload: { backup }, message: 'Writing configuration and restarting the access point' });
      await this.provider.applyConfig(next, changed);

      this.operations.update(opId, { stage: 'verifying', message: 'Checking broadcast, AP address and DHCP' });
      const health = await this.provider.getHealth();
      if (!health.healthy) throw new Error(`Access point unhealthy after applying changes: ${health.issues.join('; ')}`);

      this.bus.publish('ap.config.changed', { changedFields: changed });
      if (requiresConfirmation) {
        this.operations.update(opId, {
          status: 'awaiting_confirmation',
          stage: 'awaiting_confirmation',
          deadlineInMs: this.config.network.apConfirmTimeoutMs,
          message: 'Reconnect to the access point and confirm the change, otherwise it will be reverted automatically.',
        });
        this.scheduleConfirmTimeout(opId, this.config.network.apConfirmTimeoutMs);
        return; // lock stays held until confirm/rollback
      }
      await this.guard.end(opId);
      this.operations.finish(opId, 'succeeded', { stage: 'applied', message: 'Changes applied' });
      this.audit.record('ap.config.applied', actor, next.ssid, { changedFields: changed });
      this.lock.release(NETWORK_LOCK, opId);
    } catch (err) {
      this.logger.error('Applying AP configuration failed', { error: (err as Error).message });
      await this.rollback(opId, `Failed to apply: ${(err as Error).message}`, actor, backup);
    }
  }

  private scheduleConfirmTimeout(opId: string, ms: number): void {
    if (this.confirmTimer) clearTimeout(this.confirmTimer);
    this.confirmTimer = setTimeout(() => {
      this.tasks.run(() => this.rollback(opId, 'The change was not confirmed in time and has been reverted.', SYSTEM_ACTOR));
    }, Math.max(0, ms));
    this.confirmTimer.unref();
  }

  async confirm(actor: ActorContext): Promise<void> {
    const pending = this.pendingChange();
    if (!pending) throw Errors.notFound('There is no pending access point change');
    if (this.confirmTimer) clearTimeout(this.confirmTimer);
    await this.guard.end(pending.operationId);
    this.operations.finish(pending.operationId, 'succeeded', { stage: 'confirmed', message: 'Change confirmed', deadlineInMs: null });
    this.audit.record('ap.config.confirmed', actor, null, { changedFields: pending.changedFields });
    this.lock.release(NETWORK_LOCK, pending.operationId);
  }

  async revert(actor: ActorContext): Promise<void> {
    const pending = this.pendingChange();
    if (!pending) throw Errors.notFound('There is no pending access point change');
    await this.rollback(pending.operationId, 'Change reverted by the user', actor);
  }

  private async rollback(opId: string, reason: string, actor: ActorContext, backupOverride?: ApBackup | null): Promise<void> {
    if (this.confirmTimer) clearTimeout(this.confirmTimer);
    const op = this.operations.get(opId);
    const backup = backupOverride ?? (op?.payload as ApOperationPayload | undefined)?.backup ?? null;
    this.operations.update(opId, { stage: 'rolling_back', message: reason });
    try {
      let restoreError: string | null = null;
      try {
        if (backup) await this.provider.restore(backup);
      } catch (err) {
        restoreError = (err as Error).message;
      }
      let health = await this.verifyLocalAccess();
      if ((restoreError || !health.healthy) && (await this.guard.pending())?.id === opId) {
        // Independent second attempt by the guard (same code path it uses after a crash).
        this.operations.update(opId, { stage: 'guard_rollback', message: 'Running the independent network guard rollback' });
        const g = await this.guard.rollbackNow();
        health = await this.verifyLocalAccess();
        if (g.ok) restoreError = null;
      }
      if (restoreError || !health.healthy) {
        const why = [restoreError, ...health.issues].filter(Boolean).join('; ');
        this.logger.error('AP rollback could not be verified', { why });
        this.operations.finish(opId, 'failed', { stage: 'rollback_failed', message: `Rollback could not be verified: ${why}. The network guard will retry.`, errorCode: 'ROLLBACK_FAILED', deadlineInMs: null });
        this.audit.record('ap.config.rollback_failed', actor, null, { reason, why });
        return; // guard transaction intentionally kept: the guard timer retries
      }
      await this.guard.end(opId);
      this.operations.finish(opId, 'rolled_back', { stage: 'rolled_back', message: reason, errorCode: 'ROLLED_BACK', deadlineInMs: null });
      this.audit.record('ap.config.rolled_back', actor, null, { reason });
    } finally {
      this.lock.release(NETWORK_LOCK, opId);
    }
  }
}
