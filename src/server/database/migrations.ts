import type Database from 'better-sqlite3';
import type { Logger } from '../utils/logger';

interface Migration {
  version: number;
  name: string;
  up: string;
}

/**
 * Append-only list. Never edit a released migration; add a new one instead.
 * The schema version is stored in PRAGMA user_version.
 */
export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial schema',
    up: `
      CREATE TABLE users (
        id                   INTEGER PRIMARY KEY AUTOINCREMENT,
        username             TEXT NOT NULL UNIQUE COLLATE NOCASE,
        password_hash        TEXT NOT NULL,
        must_change_password INTEGER NOT NULL DEFAULT 0,
        created_at           TEXT NOT NULL,
        updated_at           TEXT NOT NULL,
        last_login_at        TEXT,
        password_changed_at  TEXT
      );

      CREATE TABLE sessions (
        id            TEXT PRIMARY KEY,           -- sha256(session token); the raw token only lives in the cookie
        user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        csrf_token    TEXT NOT NULL,
        created_at    TEXT NOT NULL,
        last_seen_at  TEXT NOT NULL,
        expires_at    TEXT NOT NULL,
        ip            TEXT,
        user_agent    TEXT
      );
      CREATE INDEX idx_sessions_user ON sessions(user_id);
      CREATE INDEX idx_sessions_expires ON sessions(expires_at);

      CREATE TABLE saved_networks (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        ssid              TEXT NOT NULL UNIQUE,
        security          TEXT NOT NULL,
        hidden            INTEGER NOT NULL DEFAULT 0,
        auto_connect      INTEGER NOT NULL DEFAULT 1,
        priority          INTEGER NOT NULL DEFAULT 0,
        secret            TEXT,                  -- derived PSK (hex) or SAE passphrase; never returned by the API
        secret_type       TEXT,                  -- 'psk-hex' | 'passphrase' | NULL (open)
        provider_ref      TEXT,
        last_connected_at TEXT,
        created_at        TEXT NOT NULL,
        updated_at        TEXT NOT NULL
      );

      CREATE TABLE operations (
        id          TEXT PRIMARY KEY,
        type        TEXT NOT NULL,
        status      TEXT NOT NULL,
        stage       TEXT NOT NULL,
        message     TEXT,
        error_code  TEXT,
        payload     TEXT NOT NULL DEFAULT '{}',
        result      TEXT,
        history     TEXT NOT NULL DEFAULT '[]',
        deadline_at TEXT,
        created_at  TEXT NOT NULL,
        updated_at  TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE INDEX idx_operations_status ON operations(status);
      CREATE INDEX idx_operations_created ON operations(created_at);

      CREATE TABLE settings (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE audit_log (
        id      INTEGER PRIMARY KEY AUTOINCREMENT,
        at      TEXT NOT NULL,
        actor   TEXT,
        action  TEXT NOT NULL,
        target  TEXT,
        ip      TEXT,
        details TEXT
      );
      CREATE INDEX idx_audit_at ON audit_log(at);
    `,
  },
  {
    version: 2,
    name: 'boot-bound monotonic session timing',
    // Sessions created before this migration have no boot id and are invalidated once
    // (users sign in again after the update).
    up: `
      ALTER TABLE sessions ADD COLUMN boot_id TEXT;
      ALTER TABLE sessions ADD COLUMN created_mono INTEGER;
      ALTER TABLE sessions ADD COLUMN last_seen_mono INTEGER;
    `,
  },
];

export function runMigrations(db: Database.Database, logger: Logger): void {
  const current = db.pragma('user_version', { simple: true }) as number;
  const pending = MIGRATIONS.filter((m) => m.version > current).sort((a, b) => a.version - b.version);
  for (const migration of pending) {
    db.transaction(() => {
      db.exec(migration.up);
      db.pragma(`user_version = ${migration.version}`);
    })();
    logger.info(`Applied database migration ${migration.version}: ${migration.name}`);
  }
}
