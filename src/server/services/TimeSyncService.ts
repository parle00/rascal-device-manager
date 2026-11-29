import type { TimeStatusDto } from '@shared/types';
import type { ISystemProvider } from '../providers/interfaces';
import type { Clock } from '../utils/clock';
import type { EventBus } from '../utils/eventBus';
import type { Logger } from '../utils/logger';
import type { ConnectivityService } from './ConnectivityService';

/** Backoff between sync attempts while Internet is available but the clock is not synchronised. */
export const TIME_SYNC_BACKOFF_MS = [0, 30_000, 120_000, 300_000, 900_000];

/**
 * Keeps the RTC-less device's clock in sync once Internet is reachable.
 *
 * Seen on the device: chrony active, sources empty, "Not synchronised" although DNS worked;
 * `chronyc online/refresh/burst` (sometimes a chrony restart) fixed it. This service triggers that
 * through the privileged helper (rate-limited there as well) when — and only when — Internet is
 * available, never blocks a Wi-Fi connection, and never touches chrony's configuration.
 */
export class TimeSyncService {
  private inFlight: Promise<void> | null = null;
  private attempts = 0;
  private nextAllowedMono = 0;
  private lastAttempt: { at: string; result: string } | null = null;
  private lastSuccessfulSync: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private unsubscribe: (() => void) | null = null;
  private cache: { at: number; value: TimeStatusDto } | null = null;

  constructor(
    private readonly provider: ISystemProvider,
    private readonly connectivity: ConnectivityService,
    private readonly bus: EventBus,
    private readonly logger: Logger,
    private readonly clock: Clock,
    private readonly options: { enabled: boolean; scale: number },
  ) {}

  start(): void {
    if (!this.options.enabled) return;
    this.unsubscribe = this.bus.subscribe('internet.changed', (e) => {
      if (e.status === 'available') void this.maybeSync('internet became available');
    });
    this.timer = setInterval(() => void this.maybeSync('periodic check'), Math.max(1000, Math.round(60_000 / this.options.scale)));
    this.timer.unref();
  }

  stop(): void {
    this.unsubscribe?.();
    if (this.timer) clearInterval(this.timer);
  }

  async status(): Promise<TimeStatusDto> {
    if (this.cache && this.clock.monoNow() - this.cache.at < 5000 / this.options.scale) return this.cache.value;
    const t = await this.provider.getTimeStatus().catch(() => null);
    if (t?.synchronized && t.refTime) this.lastSuccessfulSync = t.refTime;
    const value: TimeStatusDto = {
      systemTime: new Date(this.clock.wallNow()).toISOString(),
      timezone: t?.timezone ?? null,
      ntpService: t?.ntpService ?? 'unknown',
      synchronized: t?.synchronized ?? false,
      chrony: t?.chrony ?? { installed: false, stratum: null, leapStatus: null, sources: null },
      lastSuccessfulSync: this.lastSuccessfulSync,
      syncing: !!this.inFlight,
      lastAttempt: this.lastAttempt,
      message: !t
        ? 'Time status unavailable'
        : t.synchronized
          ? null
          : t.ntpService === 'not-installed'
            ? 'chrony is not installed: the clock cannot be synchronised automatically.'
            : 'The clock is not synchronised yet (no RTC). Dates shown may be wrong until the device reaches the Internet.',
    };
    this.cache = { at: this.clock.monoNow(), value };
    return value;
  }

  /** Non-blocking: returns immediately if a sync runs, Internet is down or the backoff applies. */
  maybeSync(reason: string): Promise<void> {
    if (!this.options.enabled || this.inFlight) return this.inFlight ?? Promise.resolve();
    this.inFlight = this.run(reason).finally(() => {
      this.inFlight = null;
      this.cache = null;
    });
    return this.inFlight;
  }

  private async run(reason: string): Promise<void> {
    const status = await this.provider.getTimeStatus().catch(() => null);
    if (!status || status.synchronized) {
      if (status?.synchronized) this.attempts = 0;
      return;
    }
    if (status.ntpService === 'not-installed') return;
    if (this.connectivity.get().status !== 'available') return; // no Internet → no restart loops
    if (this.clock.monoNow() < this.nextAllowedMono) return;

    const result = await this.provider.syncTime(reason).catch((err: Error) => ({ result: 'failed', synchronized: false, detail: err.message }));
    this.lastAttempt = { at: new Date(this.clock.wallNow()).toISOString(), result: result.result };
    this.logger.info('time sync', { reason, result: result.result, synchronized: result.synchronized, detail: result.detail });
    if (result.synchronized) {
      this.attempts = 0;
      this.nextAllowedMono = 0;
      this.lastSuccessfulSync = new Date(this.clock.wallNow()).toISOString();
      this.bus.publish('time.synced', { at: this.lastSuccessfulSync });
      return;
    }
    this.attempts++;
    const delay = TIME_SYNC_BACKOFF_MS[Math.min(this.attempts, TIME_SYNC_BACKOFF_MS.length - 1)]!;
    this.nextAllowedMono = this.clock.monoNow() + delay / this.options.scale;
  }
}
