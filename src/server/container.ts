import type { AppConfig } from './config/env';
import { openDatabase, type Db } from './database/connection';
import { createProviders, type DeviceProviders } from './providers';
import { AuditLogRepository } from './repositories/AuditLogRepository';
import { OperationRepository } from './repositories/OperationRepository';
import { SavedNetworkRepository } from './repositories/SavedNetworkRepository';
import { SessionRepository } from './repositories/SessionRepository';
import { SettingsRepository } from './repositories/SettingsRepository';
import { UserRepository } from './repositories/UserRepository';
import { AccessPointService } from './services/AccessPointService';
import { AuditService } from './services/AuditService';
import { AuthService } from './services/AuthService';
import { ConnectivityService } from './services/ConnectivityService';
import { DashboardService } from './services/DashboardService';
import { LoginRateLimiter } from './services/LoginRateLimiter';
import { OperationService } from './services/OperationService';
import { SystemService } from './services/SystemService';
import { TimeSyncService } from './services/TimeSyncService';
import { WifiService } from './services/WifiService';
import { KeyedLock, TaskTracker } from './utils/async';
import { Clock } from './utils/clock';
import { deriveWpaPsk } from './utils/crypto';
import { EventBus } from './utils/eventBus';
import { createLogger, type Logger } from './utils/logger';

export interface AppContainer {
  config: AppConfig;
  logger: Logger;
  db: Db;
  bus: EventBus;
  tasks: TaskTracker;
  clock: Clock;
  providers: DeviceProviders;
  repositories: {
    users: UserRepository;
    sessions: SessionRepository;
    savedNetworks: SavedNetworkRepository;
    operations: OperationRepository;
    settings: SettingsRepository;
    audit: AuditLogRepository;
  };
  services: {
    audit: AuditService;
    auth: AuthService;
    operations: OperationService;
    connectivity: ConnectivityService;
    timeSync: TimeSyncService;
    accessPoint: AccessPointService;
    wifi: WifiService;
    system: SystemService;
    dashboard: DashboardService;
  };
}

/** Composition root: wires repositories, providers and services together. */
export async function createContainer(config: AppConfig): Promise<AppContainer> {
  const logger = createLogger('rdm');
  const db = openDatabase(config.databaseFile, logger.child('db'));
  const bus = new EventBus();
  const lock = new KeyedLock();
  const tasks = new TaskTracker();
  const clock = new Clock();

  const repositories = {
    users: new UserRepository(db),
    sessions: new SessionRepository(db),
    savedNetworks: new SavedNetworkRepository(db),
    operations: new OperationRepository(db),
    settings: new SettingsRepository(db),
    audit: new AuditLogRepository(db),
  };

  const providers = await createProviders(config, repositories.settings, logger.child('provider'), clock);
  if (config.network.legacyConnectTimeoutSeconds !== null) {
    logger.warn(`WIFI_CONNECT_TIMEOUT_SECONDS=${config.network.legacyConnectTimeoutSeconds} is deprecated and ignored; use the per-stage WIFI_*_TIMEOUT_SECONDS budgets`);
  }

  const audit = new AuditService(repositories.audit, logger.child('audit'));
  const operations = new OperationService(repositories.operations, bus, logger.child('ops'), clock);
  const auth = new AuthService(config, repositories.users, repositories.sessions, new LoginRateLimiter(config.security.login, clock), audit, logger.child('auth'), clock);
  const scale = config.deviceMode === 'mock' ? config.mock.speed : 1;
  const connectivity = new ConnectivityService(providers.wifi, { intervalMs: config.network.internetCheckIntervalMs, scale }, logger.child('internet'), bus, clock);
  const timeSync = new TimeSyncService(providers.system, connectivity, bus, logger.child('time'), clock, { enabled: config.network.timeSyncEnabled, scale });
  const accessPoint = new AccessPointService(providers.accessPoint, providers.wifi, operations, lock, audit, bus, config, logger.child('ap'), tasks, providers.guard, clock);
  const wifi = new WifiService(providers.wifi, accessPoint, repositories.savedNetworks, operations, connectivity, lock, audit, bus, config, logger.child('wifi'), tasks, providers.guard, clock);
  const system = new SystemService(providers.system, operations, audit, bus, config, clock);
  const dashboard = new DashboardService(system, wifi, accessPoint, timeSync);

  return {
    config,
    logger,
    db,
    bus,
    tasks,
    clock,
    providers,
    repositories,
    services: { audit, auth, operations, connectivity, timeSync, accessPoint, wifi, system, dashboard },
  };
}

/** Mock mode only: on a fresh database, pre-save one network so auto-connect has something to do. */
async function seedMockData(c: AppContainer): Promise<void> {
  if (c.config.deviceMode !== 'mock' || c.repositories.settings.get('mock.seeded')) return;
  c.repositories.settings.set('mock.seeded', true);
  if (c.repositories.savedNetworks.list().length) return;
  c.repositories.savedNetworks.upsert({
    ssid: 'Rascal-Home',
    security: 'wpa2-psk',
    hidden: false,
    autoConnect: true,
    secret: await deriveWpaPsk('rascal1234', 'Rascal-Home'),
    secretType: 'psk-hex',
    providerRef: 'mock:Rascal-Home',
    lastConnectedAt: new Date(Date.now() - 86400_000).toISOString(),
  });
}

export async function initializeContainer(c: AppContainer): Promise<void> {
  await c.services.auth.ensureInitialAdmin();
  c.services.auth.startCleanup();
  c.services.operations.recoverOnStartup();
  await seedMockData(c);
  await c.services.system.initialize();
  await c.providers.guard.initialize();
  await c.services.accessPoint.initialize();
  await c.services.wifi.initialize();
  c.services.timeSync.start();
}

export async function disposeContainer(c: AppContainer): Promise<void> {
  c.services.auth.stop();
  c.services.connectivity.stop();
  c.services.timeSync.stop();
  c.services.wifi.stopReconciler();
  c.services.accessPoint.stop();
  // Let in-flight operations finish (or time out) before closing the database.
  await c.tasks.drain(5000);
  await Promise.allSettled([c.providers.guard.dispose(), c.providers.wifi.dispose(), c.providers.accessPoint.dispose(), c.providers.system.dispose()]);
  c.db.close();
}
