import type { WifiSecurity } from '@shared/types';
import type { Db } from '../database/connection';
import type { SavedNetwork, SavedNetworkSecret, SecretType } from '../models';
import { nowIso } from '../utils/time';

interface Row {
  id: number;
  ssid: string;
  security: string;
  hidden: number;
  auto_connect: number;
  priority: number;
  secret: string | null;
  secret_type: string | null;
  provider_ref: string | null;
  last_connected_at: string | null;
  created_at: string;
  updated_at: string;
}

/** Explicit column list: the secret is deliberately excluded from normal reads. */
const PUBLIC_COLUMNS = 'id, ssid, security, hidden, auto_connect, priority, provider_ref, last_connected_at, created_at, updated_at';

const toModel = (r: Omit<Row, 'secret' | 'secret_type'>): SavedNetwork => ({
  id: r.id,
  ssid: r.ssid,
  security: r.security as WifiSecurity,
  hidden: r.hidden === 1,
  autoConnect: r.auto_connect === 1,
  priority: r.priority,
  providerRef: r.provider_ref,
  lastConnectedAt: r.last_connected_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export interface UpsertSavedNetwork {
  ssid: string;
  security: WifiSecurity;
  hidden: boolean;
  autoConnect: boolean;
  secret: string | null;
  secretType: SecretType | null;
  providerRef: string | null;
  lastConnectedAt?: string | null;
}

export class SavedNetworkRepository {
  constructor(private readonly db: Db) {}

  /** Ordered by priority (highest first). */
  list(): SavedNetwork[] {
    const rows = this.db.prepare(`SELECT ${PUBLIC_COLUMNS} FROM saved_networks ORDER BY priority DESC, id ASC`).all() as Row[];
    return rows.map(toModel);
  }

  findById(id: number): SavedNetwork | null {
    const row = this.db.prepare(`SELECT ${PUBLIC_COLUMNS} FROM saved_networks WHERE id = ?`).get(id) as Row | undefined;
    return row ? toModel(row) : null;
  }

  findBySsid(ssid: string): SavedNetwork | null {
    const row = this.db.prepare(`SELECT ${PUBLIC_COLUMNS} FROM saved_networks WHERE ssid = ?`).get(ssid) as Row | undefined;
    return row ? toModel(row) : null;
  }

  getSecret(id: number): SavedNetworkSecret {
    const row = this.db.prepare('SELECT secret, secret_type FROM saved_networks WHERE id = ?').get(id) as
      | Pick<Row, 'secret' | 'secret_type'>
      | undefined;
    return { secret: row?.secret ?? null, secretType: (row?.secret_type as SecretType | null) ?? null };
  }

  maxPriority(): number {
    return (this.db.prepare('SELECT COALESCE(MAX(priority), 0) AS p FROM saved_networks').get() as { p: number }).p;
  }

  /** Inserts or updates by SSID. New networks get the highest priority. */
  upsert(input: UpsertSavedNetwork): SavedNetwork {
    const now = nowIso();
    const existing = this.findBySsid(input.ssid);
    if (existing) {
      this.db
        .prepare(
          `UPDATE saved_networks SET security = ?, hidden = ?, auto_connect = ?, secret = ?, secret_type = ?,
             provider_ref = ?, last_connected_at = COALESCE(?, last_connected_at), updated_at = ? WHERE id = ?`,
        )
        .run(
          input.security,
          input.hidden ? 1 : 0,
          input.autoConnect ? 1 : 0,
          input.secret,
          input.secretType,
          input.providerRef,
          input.lastConnectedAt ?? null,
          now,
          existing.id,
        );
      return this.findById(existing.id)!;
    }
    const info = this.db
      .prepare(
        `INSERT INTO saved_networks (ssid, security, hidden, auto_connect, priority, secret, secret_type, provider_ref,
           last_connected_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.ssid,
        input.security,
        input.hidden ? 1 : 0,
        input.autoConnect ? 1 : 0,
        this.maxPriority() + 1,
        input.secret,
        input.secretType,
        input.providerRef,
        input.lastConnectedAt ?? null,
        now,
        now,
      );
    return this.findById(Number(info.lastInsertRowid))!;
  }

  update(id: number, patch: { autoConnect?: boolean; priority?: number }): void {
    const sets: string[] = [];
    const values: (string | number)[] = [];
    if (patch.autoConnect !== undefined) {
      sets.push('auto_connect = ?');
      values.push(patch.autoConnect ? 1 : 0);
    }
    if (patch.priority !== undefined) {
      sets.push('priority = ?');
      values.push(patch.priority);
    }
    if (!sets.length) return;
    sets.push('updated_at = ?');
    values.push(nowIso(), id);
    this.db.prepare(`UPDATE saved_networks SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  }

  markConnected(id: number): void {
    const now = nowIso();
    this.db.prepare('UPDATE saved_networks SET last_connected_at = ?, updated_at = ? WHERE id = ?').run(now, now, id);
  }

  /**
   * Re-numbers priorities to a dense N..1 sequence while keeping order.
   * `preferId` wins ties so that a just-moved network lands where the user put it.
   */
  normalizePriorities(preferId?: number): void {
    const rows = this.db.prepare('SELECT id, priority FROM saved_networks').all() as { id: number; priority: number }[];
    rows.sort((a, b) => b.priority - a.priority || (a.id === preferId ? -1 : b.id === preferId ? 1 : a.id - b.id));
    const stmt = this.db.prepare('UPDATE saved_networks SET priority = ? WHERE id = ?');
    this.db.transaction(() => rows.forEach((r, i) => stmt.run(rows.length - i, r.id)))();
  }

  delete(id: number): boolean {
    return this.db.prepare('DELETE FROM saved_networks WHERE id = ?').run(id).changes > 0;
  }
}
