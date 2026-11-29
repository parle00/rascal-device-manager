import type { RequestHandler } from 'express';
import { Errors } from '../utils/errors';

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Defence in depth against CSRF (in addition to SameSite=Strict cookies and the CSRF token):
 * state-changing requests must be JSON and, when the browser sends an Origin header, it must
 * match the Host the request was sent to.
 */
export const originCheck: RequestHandler = (req, _res, next) => {
  if (SAFE.has(req.method)) return next();
  const origin = req.get('origin');
  if (origin) {
    try {
      if (new URL(origin).host !== req.get('host')) return next(Errors.forbidden('Cross-origin request rejected'));
    } catch {
      return next(Errors.forbidden('Invalid Origin header'));
    }
  }
  const hasBody = Number(req.get('content-length') ?? 0) > 0 || req.get('transfer-encoding');
  if (hasBody && !req.is('application/json')) return next(Errors.badRequest('Content-Type must be application/json'));
  next();
};
