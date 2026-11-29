import type { DashboardSummaryDto } from '@shared/types';
import type { AccessPointService } from './AccessPointService';
import type { SystemService } from './SystemService';
import type { TimeSyncService } from './TimeSyncService';
import type { WifiService } from './WifiService';

/** One request instead of five: keeps polling cheap on low-power hardware. */
export class DashboardService {
  constructor(
    private readonly system: SystemService,
    private readonly wifi: WifiService,
    private readonly ap: AccessPointService,
    private readonly time: TimeSyncService,
  ) {}

  async summary(): Promise<DashboardSummaryDto> {
    const [info, resources, wifi, accessPoint, services, time] = await Promise.all([
      this.system.getInfo(),
      this.system.getResources(),
      this.wifi.getStatus(),
      this.ap.getStatus(),
      this.system.getServices(),
      this.time.status(),
    ]);
    return { info, resources, wifi, accessPoint, services, time };
  }
}
