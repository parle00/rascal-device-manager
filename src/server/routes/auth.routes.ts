import { Router } from 'express';
import type { AppContainer } from '../container';
import { AuthController } from '../controllers/AuthController';
import { requireAuth, requireCsrf, validate } from '../middleware';
import { changePasswordSchema, loginSchema } from '../validators';

export function authRoutes(c: AppContainer): Router {
  const ctl = new AuthController(c.services.auth, c.config);
  const r = Router();
  const authedAllowPending = requireAuth({ allowPendingPasswordChange: true });

  r.post('/login', validate('body', loginSchema), ctl.login);
  r.post('/logout', authedAllowPending, requireCsrf, ctl.logout);
  r.get('/me', authedAllowPending, ctl.me);
  r.post('/change-password', authedAllowPending, requireCsrf, validate('body', changePasswordSchema), ctl.changePassword);
  return r;
}
