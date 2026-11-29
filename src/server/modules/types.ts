import type { Router } from 'express';
import type { AppContainer } from '../container';

/**
 * A feature module mounts its own router under /api/<basePath>.
 *
 * Future modules (camera, GPIO, sensors, Bluetooth, OTA updates, …) implement this interface,
 * add their provider interface + mock/linux implementations, and register here. Nothing in
 * the core needs to change.
 */
export interface ServerModule {
  id: string;
  name: string;
  basePath: string;
  /** When true (default) the router is behind requireAuth + CSRF protection. */
  requiresAuth: boolean;
  createRouter(container: AppContainer): Router;
}
