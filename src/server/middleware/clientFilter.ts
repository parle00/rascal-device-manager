import type { RequestHandler } from 'express';
import { ipInCidr } from '@shared/network';

/**
 * Optional network-level allowlist (ALLOWED_CLIENT_CIDRS). In production this is set to the
 * local AP subnet so the panel is never reachable from the external network wlan0 joins.
 */
export function clientFilter(cidrs: string[]): RequestHandler {
  if (!cidrs.length) return (_req, _res, next) => next();
  return (req, res, next) => {
    const ip = req.clientIp;
    const isLoopback = ip === '::1' || ip === '127.0.0.1';
    if (ip && (isLoopback || cidrs.some((c) => ipInCidr(ip, c)))) return next();
    res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Access is only allowed from the local device network', requestId: req.requestId } });
  };
}
