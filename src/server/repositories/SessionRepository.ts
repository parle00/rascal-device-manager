import type { Db } from '../database/connection';
import type { Session } from '../models';
import { nowIso } from '../utils/time';

interface SessionRow {
  id: string;
  user_id: number;
  csrf_token: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  ip: string | null;
  user_agent: string | null;
  boot_id: string | null;
  created_mono: number | null;
  last_seen_mono: number | null;
}

const toSession = (r: SessionRow): Session => ({
  id: r.id,
  userId: r.user_id,
  csrfToken: r.csrf_token,
  createdAt: r.created_at,
  lastSeenAt: r.last_seen_at,
  expiresAt: r.expires_at,
  ip: r.ip,
  userAgent: r.user_agent,
  bootId: r.boot_id,
  createdMono: r.created_mono,
  lastSeenMono: r.last_seen_mono,
});

export class SessionRepository {
  constructor(private readonly db: Db) {}

  create(session: Session): void {
    this.db
      .prepare(
        `INSERT INTO sessions (id, user_id, csrf_token, created_at, last_seen_at, expires_at, ip, user_agent, boot_id, created_mono, last_seen_mono)
         VALUES (@id, @userId, @csrfToken, @createdAt, @lastSeenAt, @expiresAt, @ip, @userAgent, @bootId, @createdMono, @lastSeenMono)`,
      )
      .run(session);
  }

  findById(id: string): Session | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow | undefined;
    return row ? toSession(row) : null;
  }

  touch(id: string, lastSeenMono: number, at = nowIso()): void {
    this.db.prepare('UPDATE sessions SET last_seen_at = ?, last_seen_mono = ? WHERE id = ?').run(at, Math.round(lastSeenMono), id);
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  deleteForUser(userId: number, exceptId?: string): number {
    const info = exceptId
      ? this.db.prepare('DELETE FROM sessions WHERE user_id = ? AND id <> ?').run(userId, exceptId)
      : this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
    return info.changes;
  }

  trimForUser(userId: number, keep: number): number {
    return this.db
      .prepare(
        `DELETE FROM sessions WHERE user_id = ? AND id NOT IN (
           SELECT id FROM sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT ?)`,
      )
      .run(userId, userId, keep).changes;
  }

  /** Removes sessions of earlier boots and sessions past their monotonic limits. */
  deleteExpired(bootId: string, nowMono: number, ttlMs: number, idleMs: number): number {
    return this.db
      .prepare(
        `DELETE FROM sessions WHERE boot_id IS NULL OR boot_id <> ?
           OR created_mono IS NULL OR ? - created_mono >= ?
           OR last_seen_mono IS NULL OR ? - last_seen_mono >= ?`,
      )
      .run(bootId, Math.round(nowMono), ttlMs, Math.round(nowMono), idleMs).changes;
  }
}
