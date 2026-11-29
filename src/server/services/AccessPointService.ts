import type {
  AccessPointConfigDto,
  AccessPointConfigUpdateRequest,
  AccessPointStatusDto,
  ApBand,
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
import type { ApBackup, IAccessPointProvider, IWifiProvider } from '../providers/interfaces';
import type { KeyedLock, TaskTracker } from '../utils/async';
import type { EventBus } from '../utils/eventBus';
import { Errors } from '../utils/errors';
import type { Logger } from '../utils/logger';
import { isoIn, isPast } from '../utils/time';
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
  ) {}

  async initialize(): Promise<void> {
    await this.provider.initialize();
    for (const op of this.operations.active('ap.config')) {
      if (op.status !== 'awaiting_confirmation') continue;
      if (isPast(op.deadlineAt)) {
        this.logger.warn('Pending AP change expired while the service was down; rolling back', { id: op.id });
        await this.rollback(op.id, 'Confirmation window expired during restart', SYSTEM_ACTOR);
      } else if (this.lock.tryAcquire(NETWORK_LOCK, op.id)) {
        this.scheduleConfirmTimeout(op.id, Date.parse(op.deadlineAt!) - Date.now());
      }
    }
    await this.ensureLocalAccess();
  }

  stop(): void {
    if (this.confirmTimer) clearTimeout(this.confirmTimer);
  }

  /** "Restore local access": make sure hostapd/dnsmasq are running. Never throws. */
  async ensureLocalAccess(): Promise<void> {
    try {
      await this.provider.ensureUp();
    } catch (err) {
      this.logger.error('Failed to ensure local access point is up', { error: (err as Error).message });
    }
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
    return { operationId: op.id, deadlineAt: op.deadlineAt, changedFields: (op.payload as ApOperationPayload).changedFields ?? [] };
  }

  async getStatus(): Promise<AccessPointStatusDto> {
    const [config, status, link] = await Promise.all([this.provider.getConfig(), this.provider.getStatus(), this.wifi.getLink()]);
    return {
      interface: this.provider.interfaceName,
      state: status.state,
      ssid: config.ssid,
      channel: status.channel || config.channel,
      frequencyMhz: status.frequencyMhz,
      band: config.band,
      security: config.security,
      ipAddress: config.ipAddress,
      macAddress: status.macAddress,
      clientCount: status.clientCount,
      uptimeSeconds: status.uptimeSeconds,
      channelLockedBySta: link.state === 'connected',
      capabilities: this.provider.capabilities(),
      pendingChange: this.pendingChange(),
    };
  }

  getClients(): Promise<ConnectedClientDto[]> {
    return this.provider.getClients();
  }

  async currentRadio(): Promise<{ channel: number; band: ApBand }> {
    const [config, status] = await Promise.all([this.provider.getConfig(), this.provider.getStatus()]);
    return { channel: status.channel || config.channel, band: config.band };
  }

  /** Used by WifiService (which already holds the network lock) to follow the STA channel. */
  async alignChannel(channel: number, band: ApBand): Promise<void> {
    await this.provider.setChannel(channel, band);
    this.bus.publish('ap.state.changed', { state: 'active' });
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
      this.operations.update(opId, { stage: 'applying', payload: { backup }, message: 'Writing configuration and restarting the access point' });
      await this.provider.applyConfig(next, changed);

      this.operations.update(opId, { stage: 'verifying', message: 'Waiting for the access point to come back' });
      const status = await this.provider.getStatus();
      if (status.state !== 'active') throw new Error(`Access point is ${status.state} after applying changes`);

      this.bus.publish('ap.config.changed', { changedFields: changed });
      if (requiresConfirmation) {
        const deadlineAt = isoIn(this.config.network.apConfirmTimeoutMs);
        this.operations.update(opId, {
          status: 'awaiting_confirmation',
          stage: 'awaiting_confirmation',
          deadlineAt,
          message: 'Reconnect to the access point and confirm the change, otherwise it will be reverted automatically.',
        });
        this.scheduleConfirmTimeout(opId, this.config.network.apConfirmTimeoutMs);
        return; // lock stays held until confirm/rollback
      }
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
    this.operations.finish(pending.operationId, 'succeeded', { stage: 'confirmed', message: 'Change confirmed', deadlineAt: null });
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
      if (backup) await this.provider.restore(backup);
      await this.ensureLocalAccess();
      this.operations.finish(opId, 'rolled_back', { stage: 'rolled_back', message: reason, errorCode: 'ROLLED_BACK', deadlineAt: null });
      this.audit.record('ap.config.rolled_back', actor, null, { reason });
    } catch (err) {
      this.logger.error('AP rollback failed', { error: (err as Error).message });
      await this.ensureLocalAccess();
      this.operations.finish(opId, 'failed', { stage: 'rollback_failed', message: `Rollback failed: ${(err as Error).message}`, errorCode: 'ROLLBACK_FAILED', deadlineAt: null });
    } finally {
      this.lock.release(NETWORK_LOCK, opId);
    }
  }
}
