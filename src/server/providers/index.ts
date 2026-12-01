import type { AppConfig } from '../config/env';
import type { SettingsRepository } from '../repositories/SettingsRepository';
import type { Clock } from '../utils/clock';
import type { Logger } from '../utils/logger';
import type { DeviceProviders } from './interfaces';
import { MockAccessPointProvider } from './mock/MockAccessPointProvider';
import { MockEnvironment } from './mock/MockEnvironment';
import { MockNetworkGuard } from './mock/MockNetworkGuard';
import { MockSystemProvider } from './mock/MockSystemProvider';
import { MockWifiProvider } from './mock/MockWifiProvider';

export type { DeviceProviders } from './interfaces';

/**
 * Selects the provider implementation for the configured DEVICE_MODE.
 * Linux providers are loaded lazily so that mock mode never even imports the
 * command-execution code paths.
 */
export async function createProviders(config: AppConfig, settings: SettingsRepository, logger: Logger, clock: Clock): Promise<DeviceProviders> {
  if (config.deviceMode === 'linux') {
    const [{ CommandRunner }, { LinuxWifiProvider }, { LinuxAccessPointProvider }, { LinuxSystemProvider }, { LinuxNetworkGuard }] = await Promise.all([
      import('../utils/commandRunner'),
      import('./linux/LinuxWifiProvider'),
      import('./linux/LinuxAccessPointProvider'),
      import('./linux/LinuxSystemProvider'),
      import('./linux/LinuxNetworkGuard'),
    ]);
    const runner = new CommandRunner({ helperPath: config.linux.helperPath, useSudo: config.linux.useSudo, logger: logger.child('cmd') });
    logger.warn(
      config.linux.allowSystemChanges
        ? 'DEVICE_MODE=linux with system changes ENABLED — the panel can modify network and power state'
        : 'DEVICE_MODE=linux in read-only mode (LINUX_ALLOW_SYSTEM_CHANGES=false)',
    );
    return {
      wifi: new LinuxWifiProvider(runner, config, logger.child('wifi'), { clock }),
      accessPoint: new LinuxAccessPointProvider(runner, config, logger.child('ap')),
      system: new LinuxSystemProvider(runner, config, logger.child('system')),
      guard: new LinuxNetworkGuard(runner, config, logger.child('guard')),
    };
  }

  const env = new MockEnvironment(config.mock.speed, settings, clock, {
    radioProfile: config.mock.radioProfile,
    dfsStart: config.mock.dfsStart,
    countryIe: config.mock.countryIe,
    allowDfs: config.network.dfsExperimental,
    countryUpdateMs: config.network.apCountryUpdateMs,
    dfsMaxCacSeconds: config.network.dfsMaxCacSeconds,
    apNetwork: { address: config.network.apAddress, prefixLength: config.network.apPrefixLength, dhcpStart: config.network.apDhcpStart, dhcpEnd: config.network.apDhcpEnd },
  });
  logger.info('DEVICE_MODE=mock — all device operations are simulated');
  const wifi = new MockWifiProvider(env, config.network.wifiInterface);
  const accessPoint = new MockAccessPointProvider(env, config.network.apInterface, { dfsMaxCacSeconds: config.network.dfsMaxCacSeconds, mode: config.network.radioMode, dfsExperimental: config.network.dfsExperimental });
  return {
    wifi,
    accessPoint,
    system: new MockSystemProvider(env, {
      apService: config.network.apService,
      dhcpService: config.network.dhcpService,
      wifiService: config.network.wifiService,
      wifiInterface: config.network.wifiInterface,
    }),
    guard: new MockNetworkGuard(env, wifi, accessPoint),
  };
}
