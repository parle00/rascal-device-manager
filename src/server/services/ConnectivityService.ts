import type { InternetStatusDto } from '@shared/types';
import type { InternetProbeOutcome, IWifiProvider, WifiLinkInfo } from '../providers/interfaces';
import type { Clock } from '../utils/clock';
import type { EventBus } from '../utils/eventBus';
import type { Logger } from '../utils/logger';

export const DEFAULT_RETRY_DELAYS_MS = [2000, 5000, 10_000];
/** Consecutive "DNS works / redirected but nothing reachable" results before saying "limited". */
export const LIMITED_AFTER = 3;

/** Identity of a station connection: a new SSID/BSSID/IP invalidates every earlier probe result. */
export function networkKey(l: Pick<WifiLinkInfo, 'state' | 'ssid' | 'bssid' | 'ipAddress'>): string | null {
  return l.state === 'connected' && l.ipAddress ? `${l.ssid ?? ''}|${l.bssid ?? ''}|${l.ipAddress}` : null;
}

interface State extends InternetStatusDto {
  key: string | null;
}

export interface ConnectivityOptions {
  intervalMs: number;
  retryDelaysMs?: number[];
  /** Mock mode: timers are divided by MOCK_SPEED like every simulated delay. */
  scale?: number;
}

/**
 * Tracks Internet reachability *separately* from the Wi-Fi link (association ≠ Internet).
 *
 * Fixes from field testing (1.1.1):
 *  - an in-flight probe started for an older link was returned for the new network ("Connected
 *    Without Internet" right after a successful connection) → results are bound to a generation
 *    per network identity and stale ones are discarded
 *  - a single probe ran right after DHCP, before the default route existed, and the next one only
 *    30 s later → readiness is checked and failures are retried after 2, 5 and 10 s
 *  - "unknown" without a check time was rendered as "No Internet" → every completed check sets
 *    checkedAt; while the first check of a network runs the status is "checking"
 */
export class ConnectivityService {
  private state: State = { status: 'unknown', checkedAt: null, latencyMs: null, detail: null, key: null };
  private generation = 0;
  private retryIndex = 0;
  private limitedStreak = 0;
  private timer: NodeJS.Timeout | null = null;
  private nextAtMono: number | null = null;
  private running: { gen: number; promise: Promise<void> } | null = null;
  private stopped = true;
  private readonly retries: number[];
  private readonly scale: number;

  constructor(
    private readonly wifi: IWifiProvider,
    private readonly options: ConnectivityOptions,
    private readonly logger: Logger,
    private readonly bus: EventBus,
    private readonly clock: Clock,
  ) {
    this.retries = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.scale = options.scale ?? 1;
  }

  start(): void {
    this.stopped = false;
    this.schedule(0);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Status for the current connection (the result of an older network is never shown). */
  get(link?: Pick<WifiLinkInfo, 'state' | 'ssid' | 'bssid' | 'ipAddress'>): InternetStatusDto {
    const { key, ...dto } = this.state;
    const next = this.nextAtMono === null ? null : Math.max(0, Math.ceil((this.nextAtMono - this.clock.monoNow()) / 1000));
    if (link && networkKey(link) !== key) {
      return networkKey(link)
        ? { status: 'checking', checkedAt: null, latencyMs: null, detail: 'Checking Internet access…', nextCheckInSeconds: 0 }
        : { status: 'unavailable', checkedAt: dto.checkedAt, latencyMs: null, detail: 'Not connected to an external network' };
    }
    return { ...dto, nextCheckInSeconds: next };
  }

  /** The station link changed (connect, rollback, disconnect): forget everything about the old one. */
  reset(): void {
    this.networkChanged(null);
    this.schedule(0);
  }

  /**
   * Runs a check for `link` now (used right after a connection) and returns its outcome.
   * Retries and periodic checks continue in the background afterwards.
   */
  async refresh(link?: WifiLinkInfo): Promise<InternetStatusDto> {
    const l = link ?? (await this.wifi.getLink());
    const key = networkKey(l);
    if (key !== this.state.key) this.networkChanged(l);
    await this.check(l, this.generation);
    this.scheduleAfterCheck();
    return this.get();
  }

  // ---------------------------------------------------------------------------

  private schedule(ms: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.nextAtMono = this.clock.monoNow() + ms / this.scale;
    this.timer = setTimeout(() => void this.tick().catch((err) => this.logger.warn('Internet check failed', { error: (err as Error).message })), Math.max(1, Math.round(ms / this.scale)));
    this.timer.unref();
  }

  private scheduleAfterCheck(): void {
    if (this.state.status === 'available' || this.state.key === null) {
      this.schedule(this.options.intervalMs);
    } else if (this.retryIndex < this.retries.length) {
      this.schedule(this.retries[this.retryIndex++]!);
    } else {
      this.schedule(this.options.intervalMs);
    }
  }

  private async tick(): Promise<void> {
    const link = await this.wifi.getLink().catch(() => null);
    if (!link) {
      this.schedule(this.options.intervalMs);
      return;
    }
    if (networkKey(link) !== this.state.key) this.networkChanged(link);
    if (this.state.key !== null) await this.check(link, this.generation);
    this.scheduleAfterCheck();
  }

  private networkChanged(link: WifiLinkInfo | null): void {
    this.generation++;
    this.retryIndex = 0;
    this.limitedStreak = 0;
    const key = link ? networkKey(link) : null;
    const before = this.state.status;
    this.state = key
      ? { status: 'checking', checkedAt: null, latencyMs: null, detail: 'Checking Internet access…', key }
      : { status: 'unavailable', checkedAt: new Date(this.clock.wallNow()).toISOString(), latencyMs: null, detail: 'Not connected to an external network', key: null };
    if (before !== this.state.status) this.publish();
  }

  /** Probe for a given generation; concurrent calls for the same generation share one probe. */
  private check(link: WifiLinkInfo, gen: number): Promise<void> {
    if (this.running && this.running.gen === gen) return this.running.promise;
    const promise = (async () => {
      let outcome: InternetProbeOutcome;
      try {
        outcome = await this.wifi.probeInternet(link);
      } catch (err) {
        outcome = { status: 'unavailable', latencyMs: null, detail: `probe error: ${(err as Error).message}`, clockSkewSuspected: false, limitedHint: false, probes: [] };
      }
      if (gen !== this.generation) {
        this.logger.debug('Discarding Internet probe result of a previous network', { gen, current: this.generation });
        return;
      }
      this.apply(outcome);
    })().finally(() => {
      if (this.running?.promise === promise) this.running = null;
    });
    this.running = { gen, promise };
    return promise;
  }

  private apply(o: InternetProbeOutcome): void {
    const before = this.state.status;
    const checkedAt = new Date(this.clock.wallNow()).toISOString();
    if (o.status === 'available') {
      this.retryIndex = 0;
      this.limitedStreak = 0;
      this.state = { ...this.state, status: 'available', checkedAt, latencyMs: o.latencyMs, detail: o.detail, clockSkewSuspected: o.clockSkewSuspected, probes: o.probes };
    } else if (o.status === 'not_ready') {
      // Not a verdict yet: the lease is there but the route/DNS is still settling.
      this.state = { ...this.state, status: 'checking', checkedAt, latencyMs: null, detail: o.detail, probes: o.probes };
    } else {
      this.limitedStreak = o.limitedHint ? this.limitedStreak + 1 : 0;
      const status = this.limitedStreak >= LIMITED_AFTER ? 'limited' : 'unavailable';
      this.state = {
        ...this.state,
        status,
        checkedAt,
        latencyMs: null,
        detail: status === 'limited' ? `Captive portal or isolated network suspected (${o.detail ?? 'no Internet host reachable'})` : o.detail,
        clockSkewSuspected: o.clockSkewSuspected,
        probes: o.probes,
      };
    }
    if (before !== this.state.status) {
      this.logger.info(`Internet status: ${this.state.status}`, { detail: this.state.detail });
      this.publish();
    }
  }

  private publish(): void {
    this.bus.publish('internet.changed', { status: this.state.status, key: this.state.key });
  }
}
