import type { LogEntryDto, LogLevel, ServiceStatusDto, SystemResourcesDto } from '@shared/types';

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

  /** Must schedule the action (not block) so the HTTP response can be delivered first. */
  reboot(): Promise<{ simulated: boolean }>;
  shutdown(): Promise<{ simulated: boolean }>;
}
