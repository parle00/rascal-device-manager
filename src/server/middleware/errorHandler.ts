import type { ErrorRequestHandler, RequestHandler } from 'express';
import type { ApiFailure } from '@shared/api';
import { AppError, Errors } from '../utils/errors';
import type { Logger } from '../utils/logger';

export const apiNotFound: RequestHandler = (req, _res, next) => next(Errors.notFound(`No API route for ${req.method} ${req.path}`));

export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (err, req, res, _next) => {
    let appError: AppError;
    if (err instanceof AppError) {
      appError = err;
    } else if (err?.type === 'entity.parse.failed') {
      appError = Errors.badRequest('Malformed JSON body');
    } else if (err?.type === 'entity.too.large') {
      appError = new AppError(413, 'BAD_REQUEST', 'Request body too large');
    } else {
      logger.error('Unhandled error', { requestId: req.requestId, path: req.path, error: err instanceof Error ? err.stack : String(err) });
      appError = Errors.internal();
    }
    if (appError.status >= 500 && err instanceof AppError) logger.warn(appError.message, { requestId: req.requestId, code: appError.code });
    if (appError.code === 'RATE_LIMITED') {
      const retry = (appError.details as { retryAfterSeconds?: number } | undefined)?.retryAfterSeconds;
      if (retry) res.setHeader('Retry-After', String(retry));
    }
    const body: ApiFailure = {
      success: false,
      error: { code: appError.code, message: appError.message, ...(appError.details !== undefined ? { details: appError.details } : {}), requestId: req.requestId },
    };
    res.status(appError.status).json(body);
  };
}
