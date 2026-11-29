import { Router } from 'express';
import type { AppContainer } from '../container';
import { SystemController } from '../controllers/SystemController';
import { validate } from '../middleware';
import { logsQuerySchema, powerActionSchema } from '../validators';

export function systemRoutes(c: AppContainer): Router {
  const ctl = new SystemController(c.services.system, c.services.dashboard, c.services.timeSync);
  const r = Router();
  r.get('/info', ctl.info);
  r.get('/time', ctl.timeStatus);
  // Safe, rate-limited chrony nudge (only acts when Internet is available and the clock is unsynced).
  r.post('/time/sync', ctl.timeSync);
  r.get('/resources', ctl.resources);
  r.get('/services', ctl.services);
  r.get('/logs', validate('query', logsQuerySchema), ctl.logs);
  // Power actions require an explicit {"confirm": true} body in addition to auth + CSRF.
  r.post('/reboot', validate('body', powerActionSchema), ctl.reboot);
  r.post('/shutdown', validate('body', powerActionSchema), ctl.shutdown);
  return r;
}

export function dashboardRoutes(c: AppContainer): Router {
  const ctl = new SystemController(c.services.system, c.services.dashboard);
  const r = Router();
  r.get('/summary', ctl.summary);
  return r;
}
