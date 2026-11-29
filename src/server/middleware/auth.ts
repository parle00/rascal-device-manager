import type { RequestHandler } from 'express';
import { CSRF_HEADER } from '@shared/api';
import type { AuthService } from '../services/AuthService';
import { parseCookies } from '../utils/cookies';
import { safeEqual } from '../utils/crypto';
import { Errors } from '../utils/errors';

/** Resolves the session cookie into req.auth (does not reject). */
export function loadSession(auth: AuthService, cookieName: string): RequestHandler {
  return (req, _res, next) => {
    const token = parseCookies(req.headers.cookie)[cookieName];
    const ctx = auth.authenticate(token);
    if (ctx) req.auth = ctx;
    next();
  };
}

export interface RequireAuthOptions {
  /** Allow access while the user still has to change the initial password. */
  allowPendingPasswordChange?: boolean;
}

export function requireAuth(options: RequireAuthOptions = {}): RequestHandler {
  return (req, _res, next) => {
    if (!req.auth) return next(Errors.unauthorized());
    if (req.auth.user.mustChangePassword && !options.allowPendingPasswordChange) return next(Errors.passwordChangeRequired());
    next();
  };
}

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Synchroniser-token CSRF protection for authenticated, state-changing requests. */
export const requireCsrf: RequestHandler = (req, _res, next) => {
  if (SAFE.has(req.method)) return next();
  const header = req.get(CSRF_HEADER);
  if (!req.auth || !header || !safeEqual(header, req.auth.session.csrfToken)) return next(Errors.csrf());
  next();
};
