import { Router } from 'express';
import type { AppContainer } from '../container';
import { AccessPointController } from '../controllers/AccessPointController';
import { validate } from '../middleware';
import { apConfigPatchSchema } from '../validators';

export function accessPointRoutes(c: AppContainer): Router {
  const ctl = new AccessPointController(c.services.accessPoint);
  const r = Router();
  r.get('/status', ctl.status);
  r.get('/config', ctl.config);
  r.patch('/config', validate('body', apConfigPatchSchema), ctl.updateConfig);
  r.post('/config/confirm', ctl.confirm);
  r.post('/config/revert', ctl.revert);
  r.get('/clients', ctl.clients);
  // Hardware / regulatory channel capabilities (DFS, No-IR, CAC, concurrent channels).
  r.get('/radio', ctl.radio);
  r.post('/radio/quarantine/clear', ctl.clearQuarantine);
  // Diagnostic bundles collected after failed AP starts (hostapd phases, iw reg, kernel log; no secrets).
  r.get('/diagnostics', ctl.diagnostics);
  r.post('/diagnostics', ctl.collectDiagnostics);
  r.get('/diagnostics/:name', ctl.diagnostic);
  return r;
}
