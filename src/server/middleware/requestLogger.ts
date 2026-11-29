import type { RequestHandler } from 'express';
import type { Logger } from '../utils/logger';

/** Polling GETs are logged at debug level to keep the journal (and the SD card) quiet. */
export function requestLogger(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      const line = `${req.method} ${req.originalUrl.split('?')[0]} ${res.statusCode} ${ms.toFixed(1)}ms`;
      if (res.statusCode >= 500) logger.warn(line, { requestId: req.requestId });
      else if (req.method !== 'GET' || res.statusCode >= 400) logger.info(line);
      else logger.debug(line);
    });
    next();
  };
}
