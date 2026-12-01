import { Router } from 'express';
import type { AppContainer } from '../container';
import { WifiController } from '../controllers/WifiController';
import { validate } from '../middleware';
import { connectSchema, idParam, savedNetworkPatchSchema } from '../validators';

export function wifiRoutes(c: AppContainer): Router {
  const ctl = new WifiController(c.services.wifi);
  const r = Router();
  r.get('/status', ctl.status);
  r.get('/networks', ctl.networks);
  r.post('/scan', ctl.scan);
  r.post('/connect', validate('body', connectSchema), ctl.connect);
  r.post('/disconnect', ctl.disconnect);
  // Re-run the independent rollback now (after a rollback that could not be verified).
  r.post('/recover', ctl.recover);
  // A rollback that gave up after the attempt limit: hide the notice (the record is kept).
  r.post('/recover/acknowledge', ctl.acknowledgeRecoveryFailure);
  r.get('/saved', ctl.saved);
  r.patch('/saved/:id', validate('params', idParam), validate('body', savedNetworkPatchSchema), ctl.updateSaved);
  r.delete('/saved/:id', validate('params', idParam), ctl.forgetSaved);
  return r;
}
