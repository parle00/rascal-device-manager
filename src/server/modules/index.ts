import { accessPointRoutes } from '../routes/accessPoint.routes';
import { operationRoutes } from '../routes/operations.routes';
import { dashboardRoutes, systemRoutes } from '../routes/system.routes';
import { wifiRoutes } from '../routes/wifi.routes';
import type { ServerModule } from './types';

/** Core feature modules. Add future modules (camera, gpio, sensors, …) to this list. */
export const coreModules: ServerModule[] = [
  { id: 'dashboard', name: 'Dashboard', basePath: 'dashboard', requiresAuth: true, createRouter: dashboardRoutes },
  { id: 'wifi', name: 'Wi-Fi', basePath: 'wifi', requiresAuth: true, createRouter: wifiRoutes },
  { id: 'access-point', name: 'Access Point', basePath: 'access-point', requiresAuth: true, createRouter: accessPointRoutes },
  { id: 'system', name: 'System', basePath: 'system', requiresAuth: true, createRouter: systemRoutes },
  { id: 'operations', name: 'Operations', basePath: 'operations', requiresAuth: true, createRouter: operationRoutes },
];
