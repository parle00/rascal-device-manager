import type { LogEntryDto, LogLevel } from '@shared/types';

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const RING_SIZE = 500;

/** Keys that must never end up in a log line. */
const SECRET_KEYS = /pass(word)?|psk|secret|token|cookie|authorization|hash/i;

function redact(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || typeof value !== 'object') return value;
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SECRET_KEYS.test(k) ? '[redacted]' : redact(v, depth + 1);
  }
  return out;
}

let sequence = 0;
const ring: LogEntryDto[] = [];

export interface Logger {
  debug(message: string, meta?: unknown): void;
  info(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
  error(message: string, meta?: unknown): void;
  child(scope: string): Logger;
}

let globalLevel: LogLevel = 'info';
let silent = false;

export function configureLogger(options: { level: LogLevel; silent?: boolean }): void {
  globalLevel = options.level;
  silent = options.silent ?? false;
}

/** Recent application log lines, newest last. Used by the System → Logs screen. */
export function getRecentAppLogs(): LogEntryDto[] {
  return ring.slice();
}

export function createLogger(scope = 'app'): Logger {
  const write = (level: LogLevel, message: string, meta?: unknown) => {
    const timestamp = new Date().toISOString();
    const safeMeta = meta === undefined ? undefined : redact(meta);
    const metaText = safeMeta === undefined ? '' : ` ${JSON.stringify(safeMeta)}`;

    if (LEVELS[level] >= LEVELS.info) {
      ring.push({ id: `app-${++sequence}`, timestamp, level, source: 'app', message: `[${scope}] ${message}${metaText}` });
      if (ring.length > RING_SIZE) ring.shift();
    }
    if (silent || LEVELS[level] < LEVELS[globalLevel]) return;
    const line = `${timestamp} ${level.toUpperCase().padEnd(5)} [${scope}] ${message}${metaText}`;
    if (level === 'error' || level === 'warn') console.error(line);
    else console.log(line);
  };

  return {
    debug: (m, meta) => write('debug', m, meta),
    info: (m, meta) => write('info', m, meta),
    warn: (m, meta) => write('warn', m, meta),
    error: (m, meta) => write('error', m, meta),
    child: (child) => createLogger(`${scope}:${child}`),
  };
}
