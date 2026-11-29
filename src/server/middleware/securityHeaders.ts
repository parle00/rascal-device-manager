import helmet from 'helmet';
import type { AppConfig } from '../config/env';

/**
 * Strict CSP: everything is served from the device itself (offline first, no CDNs).
 * HSTS and upgrade-insecure-requests are only enabled when serving over HTTPS — on a
 * plain-HTTP device they would make the panel unreachable.
 */
export function securityHeaders(config: AppConfig) {
  const https = config.security.cookieSecure;
  return helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        fontSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        ...(https ? { upgradeInsecureRequests: [] } : {}),
      },
    },
    strictTransportSecurity: https ? { maxAge: 15552000, includeSubDomains: false } : false,
    crossOriginEmbedderPolicy: false,
    referrerPolicy: { policy: 'same-origin' },
  });
}
