import type { InternetStatusDto } from '@shared/types';
import type { IWifiProvider, WifiLinkInfo } from '../providers/interfaces';
import type { Logger } from '../utils/logger';

const UNKNOWN: InternetStatusDto = { status: 'unknown', checkedAt: null, latencyMs: null };

/**
 * Tracks Internet reachability *separately* from the Wi-Fi link state: being associated
 * with an access point does not imply Internet access (captive portals, isolated LANs).
 */
export class ConnectivityService {
  private current: InternetStatusDto = UNKNOWN;
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<InternetStatusDto> | null = null;

  constructor(
    private readonly wifi: IWifiProvider,
    private readonly intervalMs: number,
    private readonly logger: Logger,
  ) {}

  start(): void {
    this.timer = setInterval(() => void this.refresh().catch(() => undefined), this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  get(): InternetStatusDto {
    return this.current;
  }

  reset(): void {
    this.current = UNKNOWN;
  }

  /** Runs a probe now (deduplicated if one is already running). */
  async refresh(link?: WifiLinkInfo): Promise<InternetStatusDto> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => {
      try {
        const l = link ?? (await this.wifi.getLink());
        if (l.state !== 'connected') {
          this.current = { status: 'unavailable', checkedAt: new Date().toISOString(), latencyMs: null };
        } else {
          const previous = this.current.status;
          this.current = { ...this.current, status: previous === 'unknown' ? 'checking' : previous };
          this.current = await this.wifi.probeInternet(l);
          if (previous !== this.current.status) this.logger.info(`Internet status: ${this.current.status}`);
        }
      } catch (err) {
        this.logger.warn('Internet probe failed', { error: (err as Error).message });
        this.current = { status: 'unknown', checkedAt: new Date().toISOString(), latencyMs: null };
      } finally {
        this.inFlight = null;
      }
      return this.current;
    })();
    return this.inFlight;
  }
}
