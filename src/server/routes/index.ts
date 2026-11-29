import { Router } from 'express';
import type { AppContainer } from '../container';
import { MetaController } from '../controllers/MetaController';
import { apiNotFound, requireAuth, requireCsrf } from '../middleware';
import type { ServerModule } from '../modules/types';
import { authRoutes } from './auth.routes';

export function apiRouter(c: AppContainer, modules: ServerModule[]): Router {
  const api = Router();
  const meta = new MetaController(c.config, modules);

  api.get('/health', meta.health);
  api.get('/meta', meta.meta);
  api.use('/auth', authRoutes(c));

  for (const mod of modules) {
    const guards = mod.requiresAuth ? [requireAuth(), requireCsrf] : [];
    api.use(`/${mod.basePath}`, ...guards, mod.createRouter(c));
  }

  api.use(apiNotFound);
  return api;
}
