export * from './IWifiProvider';
export * from './IAccessPointProvider';
export * from './ISystemProvider';
export * from './INetworkGuard';

import type { IAccessPointProvider } from './IAccessPointProvider';
import type { INetworkGuard } from './INetworkGuard';
import type { ISystemProvider } from './ISystemProvider';
import type { IWifiProvider } from './IWifiProvider';

export interface DeviceProviders {
  wifi: IWifiProvider;
  accessPoint: IAccessPointProvider;
  system: ISystemProvider;
  guard: INetworkGuard;
}
