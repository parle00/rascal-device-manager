import fs from 'node:fs';
import path from 'node:path';
import compression from 'compression';
import express, { type Express } from 'express';
import type { AppContainer } from './container';
import { clientFilter, errorHandler, loadSession, originCheck, requestContext, requestLogger, securityHeaders, apiRateLimit } from './middleware';
import { coreModules } from './modules';
import type { ServerModule } from './modules/types';
import { apiRouter } from './routes';

export function createApp(c: AppContainer, modules: ServerModule[] = coreModules): Express {
  const app = express();
  const { config } = c;

  app.disable('x-powered-by');
  app.set('trust proxy', config.security.trustProxy);
  app.set('etag', false);

  app.use(requestContext);
  app.use(clientFilter(config.security.allowedClientCidrs));
  app.use(securityHeaders(config));
  app.use(compression());

  app.use(
    '/api',
    requestLogger(c.logger.child('http')),
    apiRateLimit(config.security.apiRateLimitPerMinute, c.clock),
    (_req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      next();
    },
    express.json({ limit: '32kb' }),
    originCheck,
    loadSession(c.services.auth, config.security.cookieName),
    apiRouter(c, modules),
  );

  // Production: the React build is served by this same process (single service, offline).
  const indexHtml = path.join(config.clientDistDir, 'index.html');
  if (config.serveClient && fs.existsSync(indexHtml)) {
    app.use(
      '/assets',
      express.static(path.join(config.clientDistDir, 'assets'), { immutable: true, maxAge: '365d', index: false, fallthrough: false }),
    );
    app.use(express.static(config.clientDistDir, { index: false, maxAge: '1h' }));
    // SPA fallback for client-side routes.
    app.use((req, res, next) => {
      if ((req.method !== 'GET' && req.method !== 'HEAD') || req.path.startsWith('/api/')) return next();
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(indexHtml);
    });
  } else if (config.serveClient && config.isProduction) {
    c.logger.warn(`Client build not found at ${config.clientDistDir}; run "npm run build"`);
  }

  app.use(errorHandler(c.logger.child('http')));
  return app;
}
