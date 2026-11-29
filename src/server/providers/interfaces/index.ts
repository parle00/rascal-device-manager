export * from './IWifiProvider';
export * from './IAccessPointProvider';
export * from './ISystemProvider';

import type { IAccessPointProvider } from './IAccessPointProvider';
import type { ISystemProvider } from './ISystemProvider';
import type { IWifiProvider } from './IWifiProvider';

export interface DeviceProviders {
  wifi: IWifiProvider;
  accessPoint: IAccessPointProvider;
  system: ISystemProvider;
}
