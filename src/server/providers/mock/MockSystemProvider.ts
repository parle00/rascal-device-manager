import type { LogEntryDto, ServiceState, ServiceStatusDto, SystemResourcesDto } from '@shared/types';
import type { ISystemProvider, LogQuery, ProviderSystemInfo, ProviderTimeStatus, TimeSyncResult } from '../interfaces';
import type { MockEnvironment } from './MockEnvironment';

const LEVEL_ORDER = { debug: 0, info: 1, warn: 2, error: 3 } as const;
const GiB = 1024 ** 3;

const walk = (value: number, step: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value + (Math.random() * 2 - 1) * step));

export interface MockServiceNames {
  apService: string;
  dhcpService: string;
  wifiService: string;
  wifiInterface: string;
}

/** Simulated Raspberry Pi 4 system metrics. Reboot/shutdown are *never* executed on the host. */
export class MockSystemProvider implements ISystemProvider {
  private cpu = 12;
  private memUsed = 0.95 * GiB;
  private rebootingUntil = 0;
  /** RTC-less boot: not synchronised until chrony gets a source. */
  readonly time = {
    synchronized: false,
    refTime: null as string | null,
    /** Real-device failure mode: chronyc sources stays empty until chrony is restarted. */
    sourcesEmptyUntilRestart: false,
    restarts: 0,
    bursts: 0,
    lastBurstMono: null as number | null,
    lastRestartMono: null as number | null,
  };

  constructor(
    private readonly env: MockEnvironment,
    private readonly names: MockServiceNames,
  ) {}

  async initialize(): Promise<void> {}

  async dispose(): Promise<void> {}

  async getInfo(): Promise<ProviderSystemInfo> {
    return {
      model: 'Raspberry Pi 4 Model B Rev 1.5',
      os: 'Ubuntu 24.04.1 LTS',
      kernel: '6.8.0-1015-raspi',
      architecture: 'arm64',
      hostname: 'rascal-device',
      serialNumber: '10000000a3f2c91e',
      uptimeSeconds: Math.floor((Date.now() - this.env.bootedAt) / 1000),
    };
  }

  async getResources(): Promise<SystemResourcesDto> {
    this.cpu = walk(this.cpu, 6, 3, 68);
    this.memUsed = walk(this.memUsed, 0.04 * GiB, 0.7 * GiB, 1.6 * GiB);
    const totalMem = 3.75 * GiB;
    const diskTotal = 29.1 * GiB;
    const diskUsed = 9.84 * GiB;
    return {
      cpu: {
        usagePercent: Math.round(this.cpu * 10) / 10,
        cores: 4,
        loadAverage: [
          Math.round((this.cpu / 25) * 100) / 100,
          Math.round((this.cpu / 30) * 100) / 100,
          Math.round((this.cpu / 34) * 100) / 100,
        ],
        temperatureC: Math.round((44 + this.cpu * 0.28 + Math.random()) * 10) / 10,
        frequencyMhz: this.cpu > 30 ? 1800 : 600,
      },
      memory: {
        totalBytes: Math.round(totalMem),
        usedBytes: Math.round(this.memUsed),
        availableBytes: Math.round(totalMem - this.memUsed),
        usagePercent: Math.round((this.memUsed / totalMem) * 1000) / 10,
      },
      disk: {
        mount: '/',
        totalBytes: Math.round(diskTotal),
        usedBytes: Math.round(diskUsed),
        freeBytes: Math.round(diskTotal - diskUsed),
        usagePercent: Math.round((diskUsed / diskTotal) * 1000) / 10,
      },
      sampledAt: new Date().toISOString(),
    };
  }

  async getServices(): Promise<ServiceStatusDto[]> {
    const booting = Date.now() < this.rebootingUntil;
    const since = new Date(this.env.bootedAt + 15_000).toISOString();
    const ap = this.env.ap;
    const apState: ServiceState = booting ? 'activating' : ap.state === 'active' ? 'active' : ap.state === 'restarting' ? 'activating' : 'failed';
    const dhcpState: ServiceState = booting ? 'activating' : ap.dhcpActive ? 'active' : ap.state === 'restarting' ? 'activating' : 'failed';
    const st = (state: ServiceState): ServiceState => (booting ? 'activating' : state);
    return [
      { name: this.names.apService, displayName: 'Access Point', description: 'hostapd on ap0 (local Wi-Fi)', state: apState, subState: apState === 'active' ? 'running' : 'start', enabled: true, since, critical: true },
      { name: this.names.dhcpService, displayName: 'DHCP Server', description: 'dnsmasq for the local network', state: dhcpState, subState: dhcpState === 'active' ? 'running' : 'start', enabled: true, since, critical: true },
      { name: this.names.wifiService, displayName: 'Wi-Fi Client', description: `wpa_supplicant on ${this.names.wifiInterface}`, state: st('active'), subState: 'running', enabled: true, since, critical: false },
      { name: 'systemd-networkd.service', displayName: 'Network Manager', description: 'systemd-networkd (Netplan backend)', state: st('active'), subState: 'running', enabled: true, since, critical: true },
      { name: 'rascal-network-guard.timer', displayName: 'Network Guard', description: 'Independent rollback & AP watchdog', state: st('active'), subState: 'waiting', enabled: true, since, critical: false },
      { name: 'rascal-device-manager.service', displayName: 'Device Manager', description: 'This management panel', state: 'active', subState: 'running', enabled: true, since, critical: true },
    ];
  }

  async getTimeStatus(): Promise<ProviderTimeStatus> {
    return {
      timezone: 'Europe/Istanbul',
      ntpService: 'active',
      synchronized: this.time.synchronized,
      chrony: {
        installed: true,
        stratum: this.time.synchronized ? 2 : 0,
        leapStatus: this.time.synchronized ? 'Normal' : 'Not synchronised',
        sources: this.time.sourcesEmptyUntilRestart ? 0 : 4,
      },
      refTime: this.time.refTime,
    };
  }

  /** Mirrors rascal_time_sync in rascal-common.sh (same rate limits, monotonic). */
  async syncTime(reason: string): Promise<TimeSyncResult> {
    const t = this.time;
    if (t.synchronized) return { result: 'synced', synchronized: true, detail: 'already synchronised' };
    const st = this.env.station;
    const online = !!st.network && !!st.ipAddress && !this.env.faults.internetDown;
    if (!online) return { result: 'no-network', synchronized: false, detail: 'no default route via wlan0' };
    const now = this.env.clock.monoNow();
    if (t.lastBurstMono !== null && now - t.lastBurstMono < 60_000 / this.env.speed) {
      return { result: 'rate-limited', synchronized: false, detail: 'burst recently requested' };
    }
    t.lastBurstMono = now;
    t.bursts++;
    this.env.log('chronyd', 'info', `chronyc online/refresh/burst 4/4 (${reason})`);
    await this.env.delay(800);
    if (!t.sourcesEmptyUntilRestart) {
      t.synchronized = true;
      t.refTime = new Date().toISOString();
      this.env.log('chronyd', 'info', 'Selected source (NTS) — System clock wrong by 4147200 seconds, adjustment started');
      return { result: 'burst', synchronized: true, detail: 'synchronised after burst' };
    }
    if (t.lastRestartMono !== null && now - t.lastRestartMono < 1_800_000 / this.env.speed) {
      return { result: 'pending', synchronized: false, detail: 'sources empty; restart rate-limited' };
    }
    t.lastRestartMono = now;
    t.restarts++;
    this.env.log('rascal-helper', 'warn', 'chrony has no sources — restarting chrony.service (rate-limited)');
    await this.env.delay(1200);
    t.sourcesEmptyUntilRestart = false;
    t.synchronized = true;
    t.refTime = new Date().toISOString();
    return { result: 'restarted', synchronized: true, detail: 'synchronised after chrony restart' };
  }

  logSources(): string[] {
    return ['kernel', 'hostapd', 'rascal-ap-setup', 'rascal-ap-ready', 'dnsmasq', 'dnsmasq-dhcp', 'wpa_supplicant', 'systemd-networkd', 'rascal-helper', 'rascal-network-guard', 'rascal-device-manager'];
  }

  async getLogs(query: LogQuery): Promise<LogEntryDto[]> {
    return this.env
      .getLogs()
      .filter((e) => (!query.source || e.source === query.source) && (!query.level || LEVEL_ORDER[e.level] >= LEVEL_ORDER[query.level]))
      .slice(-query.limit);
  }

  async reboot(): Promise<{ simulated: boolean }> {
    this.env.log('rascal-device-manager', 'warn', 'Reboot requested — SIMULATED in mock mode, the host machine is not affected');
    setTimeout(() => {
      this.env.bootedAt = Date.now();
      this.env.ap.startedAt = Date.now() + 15_000;
      this.rebootingUntil = Date.now() + Math.round(8000 / this.env.speed);
      this.env.log('kernel', 'info', 'Booting Linux on physical CPU 0x0000000000 (simulated reboot)');
    }, Math.round(2000 / this.env.speed));
    return { simulated: true };
  }

  async shutdown(): Promise<{ simulated: boolean }> {
    this.env.log('rascal-device-manager', 'warn', 'Shutdown requested — SIMULATED in mock mode, the host machine is not affected');
    return { simulated: true };
  }
}
