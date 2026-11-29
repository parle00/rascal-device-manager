import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { Logger } from '../utils/logger';
import { runMigrations } from './migrations';

export type Db = Database.Database;

export function openDatabase(file: string, logger: Logger): Db {
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  }
  const db = new Database(file);
  // WAL keeps readers non-blocking; NORMAL sync is a good trade-off for SD cards.
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  if (file !== ':memory:') {
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* best effort */
    }
  }

  runMigrations(db, logger);
  return db;
}
