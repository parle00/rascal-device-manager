import type { Db } from '../database/connection';
import type { User } from '../models';
import { nowIso } from '../utils/time';

interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  must_change_password: number;
  created_at: string;
  updated_at: string;
  last_login_at: string | null;
  password_changed_at: string | null;
}

const toUser = (r: UserRow): User => ({
  id: r.id,
  username: r.username,
  passwordHash: r.password_hash,
  mustChangePassword: r.must_change_password === 1,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  lastLoginAt: r.last_login_at,
  passwordChangedAt: r.password_changed_at,
});

export class UserRepository {
  constructor(private readonly db: Db) {}

  count(): number {
    return (this.db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c;
  }

  findById(id: number): User | null {
    const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
    return row ? toUser(row) : null;
  }

  findByUsername(username: string): User | null {
    const row = this.db.prepare('SELECT * FROM users WHERE username = ?').get(username) as UserRow | undefined;
    return row ? toUser(row) : null;
  }

  create(input: { username: string; passwordHash: string; mustChangePassword: boolean }): User {
    const now = nowIso();
    const info = this.db
      .prepare(
        `INSERT INTO users (username, password_hash, must_change_password, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(input.username, input.passwordHash, input.mustChangePassword ? 1 : 0, now, now);
    return this.findById(Number(info.lastInsertRowid))!;
  }

  updatePassword(id: number, passwordHash: string): void {
    const now = nowIso();
    this.db
      .prepare('UPDATE users SET password_hash = ?, must_change_password = 0, password_changed_at = ?, updated_at = ? WHERE id = ?')
      .run(passwordHash, now, now, id);
  }

  touchLogin(id: number): void {
    this.db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(nowIso(), id);
  }
}
