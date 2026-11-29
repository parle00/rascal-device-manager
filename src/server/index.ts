import fs from 'node:fs';
import { ConfigError, loadConfig } from './config/env';
import { APP_NAME, APP_VERSION } from './config/version';
import { createApp } from './app';
import { createContainer, disposeContainer, initializeContainer } from './container';
import { configureLogger, createLogger } from './utils/logger';

async function main(): Promise<void> {
  if (fs.existsSync('.env')) process.loadEnvFile('.env');

  const config = loadConfig();
  configureLogger({ level: config.logLevel });
  const logger = createLogger('rdm');

  if (config.deviceMode === 'linux' && process.platform !== 'linux') {
    throw new ConfigError('DEVICE_MODE=linux is only supported on Linux. Use DEVICE_MODE=mock for development.');
  }
  if (process.getuid?.() === 0) {
    logger.warn('Running as root is not required or recommended. Use the dedicated "rascal" service user (see README).');
  }

  const container = await createContainer(config);
  await initializeContainer(container);
  const app = createApp(container);

  const server = app.listen(config.port, config.host, () => {
    logger.info(`${APP_NAME} v${APP_VERSION} listening on http://${config.host}:${config.port} (mode=${config.deviceMode}, env=${config.env})`);
  });
  server.on('error', (err: NodeJS.ErrnoException) => {
    logger.error(`HTTP server error: ${err.code ?? ''} ${err.message}`);
    process.exit(1);
  });
  // Keep-alive slightly above typical proxy/browser idle timeouts; headers timeout guards slowloris.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 60_000;

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Received ${signal}, shutting down`);
    server.close(() => {
      void disposeContainer(container).finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error(err instanceof ConfigError ? `Configuration error: ${err.message}` : err);
  process.exit(1);
});
