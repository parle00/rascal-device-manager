import type { Db } from '../database/connection';
import type { AuditEntry } from '../models';
import { nowIso } from '../utils/time';

interface Row {
  id: number;
  at: string;
  actor: string | null;
  action: string;
  target: string | null;
  ip: string | null;
  details: string | null;
}

export class AuditLogRepository {
  constructor(private readonly db: Db) {}

  insert(entry: Omit<AuditEntry, 'id' | 'at'>): void {
    this.db
      .prepare('INSERT INTO audit_log (at, actor, action, target, ip, details) VALUES (?, ?, ?, ?, ?, ?)')
      .run(nowIso(), entry.actor, entry.action, entry.target, entry.ip, entry.details ? JSON.stringify(entry.details) : null);
  }

  listRecent(limit: number): AuditEntry[] {
    const rows = this.db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit) as Row[];
    return rows.map((r) => ({ ...r, details: r.details ? (JSON.parse(r.details) as Record<string, unknown>) : null }));
  }

  prune(keep: number): number {
    return this.db.prepare('DELETE FROM audit_log WHERE id NOT IN (SELECT id FROM audit_log ORDER BY id DESC LIMIT ?)').run(keep)
      .changes;
  }
}
