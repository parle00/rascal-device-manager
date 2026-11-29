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
});

export class SessionRepository {
  constructor(private readonly db: Db) {}

  create(session: Session): void {
    this.db
      .prepare(
        `INSERT INTO sessions (id, user_id, csrf_token, created_at, last_seen_at, expires_at, ip, user_agent)
         VALUES (@id, @userId, @csrfToken, @createdAt, @lastSeenAt, @expiresAt, @ip, @userAgent)`,
      )
      .run(session);
  }

  findById(id: string): Session | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow | undefined;
    return row ? toSession(row) : null;
  }

  touch(id: string, at = nowIso()): void {
    this.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(at, id);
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

  deleteExpired(idleCutoffIso: string): number {
    return this.db
      .prepare('DELETE FROM sessions WHERE expires_at <= ? OR last_seen_at <= ?')
      .run(nowIso(), idleCutoffIso).changes;
  }
}
