import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';

export const requestContext: RequestHandler = (req, res, next) => {
  req.requestId = randomUUID();
  const ip = req.ip ?? req.socket.remoteAddress ?? null;
  req.clientIp = ip?.startsWith('::ffff:') ? ip.slice(7) : ip;
  req.validated = {};
  res.setHeader('X-Request-Id', req.requestId);
  next();
};
