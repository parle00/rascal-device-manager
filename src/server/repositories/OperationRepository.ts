import type { OperationStatus, OperationType } from '@shared/types';
import type { Db } from '../database/connection';
import type { Operation } from '../models';

interface Row {
  id: string;
  type: string;
  status: string;
  stage: string;
  message: string | null;
  error_code: string | null;
  payload: string;
  result: string | null;
  history: string;
  deadline_at: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

const toModel = (r: Row): Operation => ({
  id: r.id,
  type: r.type as OperationType,
  status: r.status as OperationStatus,
  stage: r.stage,
  message: r.message,
  errorCode: r.error_code,
  payload: JSON.parse(r.payload) as Record<string, unknown>,
  result: r.result ? (JSON.parse(r.result) as unknown) : null,
  history: JSON.parse(r.history) as Operation['history'],
  deadlineAt: r.deadline_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  finishedAt: r.finished_at,
});

export class OperationRepository {
  constructor(private readonly db: Db) {}

  insert(op: Operation): void {
    this.db
      .prepare(
        `INSERT INTO operations (id, type, status, stage, message, error_code, payload, result, history, deadline_at,
           created_at, updated_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        op.id,
        op.type,
        op.status,
        op.stage,
        op.message,
        op.errorCode,
        JSON.stringify(op.payload),
        op.result === null ? null : JSON.stringify(op.result),
        JSON.stringify(op.history),
        op.deadlineAt,
        op.createdAt,
        op.updatedAt,
        op.finishedAt,
      );
  }

  save(op: Operation): void {
    this.db
      .prepare(
        `UPDATE operations SET status = ?, stage = ?, message = ?, error_code = ?, payload = ?, result = ?, history = ?,
           deadline_at = ?, updated_at = ?, finished_at = ? WHERE id = ?`,
      )
      .run(
        op.status,
        op.stage,
        op.message,
        op.errorCode,
        JSON.stringify(op.payload),
        op.result === null ? null : JSON.stringify(op.result),
        JSON.stringify(op.history),
        op.deadlineAt,
        op.updatedAt,
        op.finishedAt,
        op.id,
      );
  }

  findById(id: string): Operation | null {
    const row = this.db.prepare('SELECT * FROM operations WHERE id = ?').get(id) as Row | undefined;
    return row ? toModel(row) : null;
  }

  findByStatus(statuses: OperationStatus[], type?: OperationType): Operation[] {
    const placeholders = statuses.map(() => '?').join(',');
    const sql = `SELECT * FROM operations WHERE status IN (${placeholders})${type ? ' AND type = ?' : ''} ORDER BY created_at DESC`;
    const rows = this.db.prepare(sql).all(...statuses, ...(type ? [type] : [])) as Row[];
    return rows.map(toModel);
  }

  listRecent(limit: number): Operation[] {
    return (this.db.prepare('SELECT * FROM operations ORDER BY created_at DESC LIMIT ?').all(limit) as Row[]).map(toModel);
  }

  /** Keeps the SD card tidy: retains only the newest `keep` finished operations. */
  prune(keep: number): number {
    return this.db
      .prepare(
        `DELETE FROM operations WHERE finished_at IS NOT NULL AND id NOT IN (
           SELECT id FROM operations ORDER BY created_at DESC LIMIT ?)`,
      )
      .run(keep).changes;
  }
}
