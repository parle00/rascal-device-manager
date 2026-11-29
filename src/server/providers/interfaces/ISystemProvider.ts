import type { LogEntryDto, LogLevel, ServiceStatusDto, SystemResourcesDto } from '@shared/types';

export interface ProviderTimeStatus {
  timezone: string | null;
  ntpService: 'active' | 'inactive' | 'not-installed' | 'unknown';
  synchronized: boolean;
  chrony: { installed: boolean; stratum: number | null; leapStatus: string | null; sources: number | null };
  /** Last successful NTP update reported by chrony (ISO), if known. */
  refTime: string | null;
}

export interface TimeSyncResult {
  /** synced | burst | restarted | pending | rate-limited | not-installed | no-network | failed */
  result: string;
  synchronized: boolean;
  detail: string;
}

export interface ProviderSystemInfo {
  model: string;
  os: string;
  kernel: string;
  architecture: string;
  hostname: string;
  serialNumber: string | null;
  uptimeSeconds: number;
}

export interface LogQuery {
  source?: string;
  level?: LogLevel;
  limit: number;
}

export interface ISystemProvider {
  initialize(): Promise<void>;
  dispose(): Promise<void>;

  getInfo(): Promise<ProviderSystemInfo>;
  getResources(): Promise<SystemResourcesDto>;
  getServices(): Promise<ServiceStatusDto[]>;
  getLogs(query: LogQuery): Promise<LogEntryDto[]>;
  logSources(): string[];

  getTimeStatus(): Promise<ProviderTimeStatus>;
  /**
   * Safe, rate-limited chrony nudge (online → refresh → burst; restart only when sources stay empty).
   * Never changes chrony's configuration (NTS sources stay as configured).
   */
  syncTime(reason: string): Promise<TimeSyncResult>;

  /** Must schedule the action (not block) so the HTTP response can be delivered first. */
  reboot(): Promise<{ simulated: boolean }>;
  shutdown(): Promise<{ simulated: boolean }>;
}
