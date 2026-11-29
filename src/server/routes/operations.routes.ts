import { Router } from 'express';
import type { AppContainer } from '../container';
import { OperationController } from '../controllers/OperationController';
import { validate } from '../middleware';
import { uuidParam } from '../validators';

export function operationRoutes(c: AppContainer): Router {
  const ctl = new OperationController(c.services.operations);
  const r = Router();
  r.get('/', ctl.list);
  r.get('/:id', validate('params', uuidParam), ctl.get);
  return r;
}
