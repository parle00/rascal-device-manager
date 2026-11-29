import type { LogLevel, LogsDto, PowerActionResultDto, ServiceStatusDto, SystemInfoDto, SystemResourcesDto } from '@shared/types';
import type { AppConfig } from '../config/env';
import { APP_VERSION } from '../config/version';
import type { ISystemProvider } from '../providers/interfaces';
import type { Clock } from '../utils/clock';
import { Coalescer } from '../utils/coalesce';
import type { EventBus } from '../utils/eventBus';
import { getRecentAppLogs } from '../utils/logger';
import { nowIso } from '../utils/time';
import type { ActorContext, AuditService } from './AuditService';
import type { OperationService } from './OperationService';

const LEVEL_ORDER = { debug: 0, info: 1, warn: 2, error: 3 } as const;

export class SystemService {
  private resourcesCache: { at: number; value: SystemResourcesDto } | null = null;
  private readonly cache = new Coalescer();

  constructor(
    private readonly provider: ISystemProvider,
    private readonly operations: OperationService,
    private readonly audit: AuditService,
    private readonly bus: EventBus,
    private readonly config: AppConfig,
    private readonly clock: Clock,
  ) {}

  initialize(): Promise<void> {
    return this.provider.initialize();
  }

  async getInfo(): Promise<SystemInfoDto> {
    const info = await this.cache.run('info', 10_000, () => this.provider.getInfo());
    return {
      deviceName: this.config.deviceName,
      ...info,
      bootedAt: new Date(Date.now() - info.uptimeSeconds * 1000).toISOString(),
      appVersion: APP_VERSION,
      nodeVersion: process.version,
      deviceMode: this.config.deviceMode,
    };
  }

  /** Cached for 2 s so several open dashboards don't multiply /proc reads on a Pi Zero. */
  async getResources(): Promise<SystemResourcesDto> {
    if (this.resourcesCache && this.clock.monoNow() - this.resourcesCache.at < 2000) return this.resourcesCache.value;
    const value = await this.provider.getResources();
    this.resourcesCache = { at: this.clock.monoNow(), value };
    return value;
  }

  /** 5 × `systemctl show` per call: cached for a few seconds, concurrent callers share one call. */
  getServices(): Promise<ServiceStatusDto[]> {
    return this.cache.run('services', 5000, () => this.provider.getServices());
  }

  async getLogs(query: { source?: string; level?: LogLevel; limit: number }): Promise<LogsDto> {
    const wantApp = !query.source || query.source === 'app';
    const wantAudit = !query.source || query.source === 'audit';
    const providerSource = query.source === 'app' || query.source === 'audit' ? null : query.source;

    const entries = [
      ...(query.source && !providerSource ? [] : await this.provider.getLogs({ source: providerSource ?? undefined, level: query.level, limit: query.limit })),
      // Audit events are also written to the app log (for journald); show them once, under 'audit'.
      ...(wantApp ? getRecentAppLogs().filter((e) => !e.message.startsWith('[rdm:audit]')) : []),
      ...(wantAudit ? this.audit.asLogEntries(query.limit) : []),
    ]
      .filter((e) => !query.level || LEVEL_ORDER[e.level] >= LEVEL_ORDER[query.level])
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
      .slice(-query.limit);

    return { entries, sources: ['app', 'audit', ...this.provider.logSources()] };
  }

  async reboot(actor: ActorContext): Promise<PowerActionResultDto> {
    return this.power('reboot', actor);
  }

  async shutdown(actor: ActorContext): Promise<PowerActionResultDto> {
    return this.power('shutdown', actor);
  }

  private async power(action: 'reboot' | 'shutdown', actor: ActorContext): Promise<PowerActionResultDto> {
    const op = this.operations.create(action === 'reboot' ? 'system.reboot' : 'system.shutdown', { requestedBy: actor.actor }, 'scheduled');
    this.audit.record(`system.${action}`, actor);
    try {
      const { simulated } = action === 'reboot' ? await this.provider.reboot() : await this.provider.shutdown();
      this.operations.finish(op.id, 'succeeded', {
        stage: 'scheduled',
        message: simulated ? `${action} simulated (mock mode)` : `${action} scheduled`,
        result: { simulated },
      });
      this.bus.publish('system.power', { action, simulated });
      return { operationId: op.id, simulated, scheduledAt: nowIso() };
    } catch (err) {
      this.operations.finish(op.id, 'failed', { stage: 'failed', message: (err as Error).message, errorCode: 'POWER_ACTION_FAILED' });
      throw err;
    }
  }
}
