import type { LogEntryDto } from '@shared/types';
import type { AuditLogRepository } from '../repositories/AuditLogRepository';
import type { Logger } from '../utils/logger';

export interface ActorContext {
  actor: string | null;
  ip: string | null;
}

export const SYSTEM_ACTOR: ActorContext = { actor: 'system', ip: null };

/** Security-relevant events (logins, network and power changes). Never include secrets in details. */
export class AuditService {
  constructor(
    private readonly repo: AuditLogRepository,
    private readonly logger: Logger,
  ) {
    this.repo.prune(2000);
  }

  record(action: string, ctx: ActorContext, target: string | null = null, details: Record<string, unknown> | null = null): void {
    this.repo.insert({ action, actor: ctx.actor, ip: ctx.ip, target, details });
    this.logger.info(`audit: ${action}`, { actor: ctx.actor, ip: ctx.ip, target, ...(details ?? {}) });
  }

  asLogEntries(limit: number): LogEntryDto[] {
    return this.repo
      .listRecent(limit)
      .map((e) => ({
        id: `audit-${e.id}`,
        timestamp: e.at,
        level: e.action.includes('failed') ? ('warn' as const) : ('info' as const),
        source: 'audit',
        message: `${e.action}${e.target ? ` → ${e.target}` : ''} by ${e.actor ?? 'unknown'}${e.ip ? ` (${e.ip})` : ''}`,
      }))
      .reverse();
  }
}
