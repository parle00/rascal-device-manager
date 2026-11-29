import type { RequestHandler } from 'express';

/** Fixed-window per-IP limiter protecting the (low-power) device from request floods. */
export function apiRateLimit(perMinute: number): RequestHandler {
  const hits = new Map<string, { count: number; windowStart: number }>();
  return (req, res, next) => {
    const now = Date.now();
    const key = req.clientIp ?? 'unknown';
    const entry = hits.get(key);
    if (!entry || now - entry.windowStart >= 60_000) {
      hits.set(key, { count: 1, windowStart: now });
      if (hits.size > 5000) hits.clear();
      return next();
    }
    entry.count++;
    if (entry.count > perMinute) {
      const retry = Math.ceil((entry.windowStart + 60_000 - now) / 1000);
      res.setHeader('Retry-After', String(retry));
      res.status(429).json({ success: false, error: { code: 'RATE_LIMITED', message: 'Too many requests', details: { retryAfterSeconds: retry }, requestId: req.requestId } });
      return;
    }
    next();
  };
}
