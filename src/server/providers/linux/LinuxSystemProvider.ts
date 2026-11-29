import fs from 'node:fs/promises';
import os from 'node:os';
import type { LogEntryDto, ServiceStatusDto, SystemResourcesDto } from '@shared/types';
import type { AppConfig } from '../../config/env';
import type { ICommandRunner } from '../../utils/commandRunner';
import { Errors } from '../../utils/errors';
import type { Logger } from '../../utils/logger';
import type { ISystemProvider, LogQuery, ProviderSystemInfo, ProviderTimeStatus, TimeSyncResult } from '../interfaces';
import { cpuUsageBetween, parseChronyTracking, parseJournalJson, parseKeyValue, parseMeminfo, parseProcStat, parseSystemctlShow, type CpuTimes } from './parsers';

const LEVEL_ORDER = { debug: 0, info: 1, warn: 2, error: 3 } as const;

const readText = (file: string) => fs.readFile(file, 'utf8').catch(() => null);

interface ServiceDef {
  name: string;
  displayName: string;
  critical: boolean;
}

/**
 * Reads system state from /proc, /sys, systemd and journald. Reboot/shutdown use the
 * helper and require LINUX_ALLOW_SYSTEM_CHANGES=true. Not executed during development.
 */
export class LinuxSystemProvider implements ISystemProvider {
  private lastCpu: CpuTimes | null = null;
  private readonly services: ServiceDef[];

  constructor(
    private readonly runner: ICommandRunner,
    private readonly config: AppConfig,
    private readonly logger: Logger,
  ) {
    const n = config.network;
    this.services = [
      { name: n.apService, displayName: 'Access Point', critical: true },
      { name: n.dhcpService, displayName: 'DHCP Server', critical: true },
      { name: n.wifiService, displayName: 'Wi-Fi Client', critical: false },
      { name: 'systemd-networkd.service', displayName: 'Network Manager', critical: true },
      { name: 'rascal-network-guard.timer', displayName: 'Network Guard', critical: false },
      { name: 'rascal-device-manager.service', displayName: 'Device Manager', critical: true },
    ];
  }

  async initialize(): Promise<void> {
    this.lastCpu = parseProcStat((await readText('/proc/stat')) ?? '');
  }

  async dispose(): Promise<void> {}

  async getInfo(): Promise<ProviderSystemInfo> {
    const [model, osRelease, serial, uptime] = await Promise.all([
      readText('/proc/device-tree/model'),
      readText('/etc/os-release'),
      readText('/proc/device-tree/serial-number'),
      readText('/proc/uptime'),
    ]);
    const pretty = osRelease?.match(/^PRETTY_NAME="?([^"\n]+)"?/m)?.[1];
    return {
      model: model?.replace(/\0/g, '').trim() || 'Unknown device',
      os: pretty ?? `${os.type()} ${os.release()}`,
      kernel: os.release(),
      architecture: os.arch() === 'arm64' ? 'arm64' : os.arch(),
      hostname: os.hostname(),
      serialNumber: serial?.replace(/\0/g, '').trim() || null,
      uptimeSeconds: Math.floor(Number(uptime?.split(' ')[0] ?? os.uptime())),
    };
  }

  async getResources(): Promise<SystemResourcesDto> {
    const [stat, meminfo, temp, freq, disk] = await Promise.all([
      readText('/proc/stat'),
      readText('/proc/meminfo'),
      readText('/sys/class/thermal/thermal_zone0/temp'),
      readText('/sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq'),
      fs.statfs('/'),
    ]);
    const current = parseProcStat(stat ?? '');
    const usage = current && this.lastCpu ? cpuUsageBetween(this.lastCpu, current) : 0;
    if (current) this.lastCpu = current;

    const mem = parseMeminfo(meminfo ?? '');
    const totalMem = mem.totalBytes || os.totalmem();
    const available = mem.availableBytes || os.freemem();
    const diskTotal = disk.blocks * disk.bsize;
    const diskFree = disk.bavail * disk.bsize;
    const load = os.loadavg();

    return {
      cpu: {
        usagePercent: usage,
        cores: os.cpus().length,
        loadAverage: [round2(load[0]!), round2(load[1]!), round2(load[2]!)],
        temperatureC: temp ? Math.round(Number(temp) / 100) / 10 : null,
        frequencyMhz: freq ? Math.round(Number(freq) / 1000) : null,
      },
      memory: {
        totalBytes: totalMem,
        usedBytes: totalMem - available,
        availableBytes: available,
        usagePercent: Math.round(((totalMem - available) / totalMem) * 1000) / 10,
      },
      disk: {
        mount: '/',
        totalBytes: diskTotal,
        usedBytes: diskTotal - diskFree,
        freeBytes: diskFree,
        usagePercent: diskTotal ? Math.round(((diskTotal - diskFree) / diskTotal) * 1000) / 10 : 0,
      },
      sampledAt: new Date().toISOString(),
    };
  }

  async getServices(): Promise<ServiceStatusDto[]> {
    return Promise.all(
      this.services.map(async (svc) => {
        const { stdout } = await this.runner.run(
          '/usr/bin/systemctl',
          ['show', svc.name, '--property=ActiveState,SubState,UnitFileState,ActiveEnterTimestamp,Description'],
          { check: false },
        );
        const parsed = parseSystemctlShow(stdout);
        return { name: svc.name, displayName: svc.displayName, description: parsed.description ?? svc.name, state: parsed.state, subState: parsed.subState, enabled: parsed.enabled, since: parsed.since, critical: svc.critical };
      }),
    );
  }

  /** Read-only, no root: timedatectl + chronyc tracking/sources + systemctl. */
  async getTimeStatus(): Promise<ProviderTimeStatus> {
    const [td, tracking, sources, chronyActive] = await Promise.all([
      this.runner.run('/usr/bin/timedatectl', ['show'], { check: false }),
      this.runner.run('/usr/bin/chronyc', ['-n', 'tracking'], { check: false, timeoutMs: 5000 }).catch(() => null),
      this.runner.run('/usr/bin/chronyc', ['-n', '-c', 'sources'], { check: false, timeoutMs: 5000 }).catch(() => null),
      this.runner.run('/usr/bin/systemctl', ['is-active', 'chrony.service'], { check: false }),
    ]);
    const kv = parseKeyValue(td.stdout);
    const installed = !!tracking && tracking.exitCode === 0;
    const tr = installed ? parseChronyTracking(tracking!.stdout) : { stratum: null, leapStatus: null, refTime: null };
    const active = chronyActive.stdout.trim();
    return {
      timezone: kv.Timezone || null,
      ntpService: !installed && active !== 'active' ? 'not-installed' : active === 'active' ? 'active' : active ? 'inactive' : 'unknown',
      synchronized: kv.NTPSynchronized === 'yes',
      chrony: {
        installed,
        stratum: tr.stratum,
        leapStatus: tr.leapStatus,
        sources: sources && sources.exitCode === 0 ? sources.stdout.split('\n').filter((l) => l.trim()).length : null,
      },
      refTime: tr.refTime,
    };
  }

  /** Delegates to the helper (root): online → refresh → burst; restart only if needed, rate-limited. */
  async syncTime(reason: string): Promise<TimeSyncResult> {
    if (!this.config.linux.allowSystemChanges) return { result: 'failed', synchronized: false, detail: 'system changes disabled' };
    const res = await this.runner.helper('time-sync', [], { check: false, timeoutMs: 60_000 });
    const kv = parseKeyValue(res.stdout);
    this.logger.info('time sync attempt', { reason, result: kv.result ?? `exit ${res.exitCode}` });
    return { result: kv.result ?? 'failed', synchronized: kv.synchronized === 'yes', detail: kv.detail ?? res.stderr.trim().slice(0, 200) };
  }

  logSources(): string[] {
    return [...this.services.map((s) => s.name), 'rascal-network-guard.service'];
  }

  /** Requires the service user to be in the `systemd-journal` group. */
  async getLogs(query: LogQuery): Promise<LogEntryDto[]> {
    const units = query.source ? this.services.filter((s) => s.name === query.source).map((s) => s.name) : this.logSources();
    if (!units.length) return [];
    const args = ['-o', 'json', '--no-pager', '-n', String(Math.min(query.limit, 1000)), ...units.flatMap((u) => ['-u', u])];
    const { stdout } = await this.runner.run('/usr/bin/journalctl', args, { check: false, timeoutMs: 10_000 });
    return parseJournalJson(stdout).filter((e) => !query.level || LEVEL_ORDER[e.level] >= LEVEL_ORDER[query.level]);
  }

  async reboot(): Promise<{ simulated: boolean }> {
    if (!this.config.linux.allowSystemChanges) throw Errors.systemChangesDisabled();
    this.logger.warn('Reboot requested; executing in 3 seconds');
    setTimeout(() => void this.runner.helper('system-reboot').catch((e) => this.logger.error('reboot failed', e)), 3000);
    return { simulated: false };
  }

  async shutdown(): Promise<{ simulated: boolean }> {
    if (!this.config.linux.allowSystemChanges) throw Errors.systemChangesDisabled();
    this.logger.warn('Shutdown requested; executing in 3 seconds');
    setTimeout(() => void this.runner.helper('system-poweroff').catch((e) => this.logger.error('shutdown failed', e)), 3000);
    return { simulated: false };
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100;
