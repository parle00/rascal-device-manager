import { randomUUID } from 'node:crypto';
import { TERMINAL_OPERATION_STATUSES, type OperationDto, type OperationStatus, type OperationType } from '@shared/types';
import type { Operation } from '../models';
import type { OperationRepository } from '../repositories/OperationRepository';
import type { Clock } from '../utils/clock';
import type { EventBus } from '../utils/eventBus';
import { Errors } from '../utils/errors';
import type { Logger } from '../utils/logger';
import { nowIso } from '../utils/time';

export interface OperationPatch {
  status?: OperationStatus;
  stage?: string;
  message?: string | null;
  errorCode?: string | null;
  result?: unknown;
  payload?: Record<string, unknown>;
  deadlineAt?: string | null;
  /**
   * Sets a deadline `ms` from now on the monotonic clock (stored with the boot id) and the
   * matching display value in deadlineAt. `null` clears it.
   */
  deadlineInMs?: number | null;
}

const ACTIVE: OperationStatus[] = ['pending', 'running', 'awaiting_confirmation'];

/**
 * Persists long-running operations (Wi-Fi connect, AP changes, scans, power actions) so the
 * client can poll progress and so state survives a crash or restart.
 */
export class OperationService {
  constructor(
    private readonly repo: OperationRepository,
    private readonly bus: EventBus,
    private readonly logger: Logger,
    private readonly clock: Clock,
  ) {}

  /**
   * Remaining time of an operation deadline on the monotonic clock. 0 when the deadline was set
   * during an earlier boot (it can no longer be honoured), null when there is no deadline.
   */
  remainingMs(op: Operation): number | null {
    const mono = op.payload.deadlineMono;
    if (typeof mono !== 'number') return null;
    if (op.payload.deadlineBootId !== this.clock.bootId()) return 0;
    return Math.max(0, mono - this.clock.monoNow());
  }

  create(type: OperationType, payload: Record<string, unknown> = {}, stage = 'queued'): Operation {
    const now = nowIso();
    const op: Operation = {
      id: randomUUID(),
      type,
      status: 'running',
      stage,
      message: null,
      errorCode: null,
      payload,
      result: null,
      history: [{ stage, at: now }],
      deadlineAt: null,
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
    };
    this.repo.insert(op);
    this.bus.publish('operation.updated', this.toDto(op));
    return op;
  }

  get(id: string): Operation | null {
    return this.repo.findById(id);
  }

  getDto(id: string): OperationDto {
    const op = this.repo.findById(id);
    if (!op) throw Errors.notFound('Operation not found');
    return this.toDto(op);
  }

  update(id: string, patch: OperationPatch): Operation {
    const op = this.repo.findById(id);
    if (!op) throw Errors.notFound('Operation not found');
    const now = nowIso();
    if (patch.stage && patch.stage !== op.stage) {
      op.history.push({ stage: patch.stage, at: now, ...(patch.message ? { message: patch.message } : {}) });
      op.stage = patch.stage;
    }
    if (patch.status) op.status = patch.status;
    if (patch.message !== undefined) op.message = patch.message;
    if (patch.errorCode !== undefined) op.errorCode = patch.errorCode;
    if (patch.result !== undefined) op.result = patch.result;
    if (patch.payload) op.payload = { ...op.payload, ...patch.payload };
    if (patch.deadlineAt !== undefined) op.deadlineAt = patch.deadlineAt;
    if (patch.deadlineInMs !== undefined) {
      if (patch.deadlineInMs === null) {
        op.deadlineAt = null;
        delete op.payload.deadlineMono;
        delete op.payload.deadlineBootId;
      } else {
        op.deadlineAt = new Date(this.clock.wallNow() + patch.deadlineInMs).toISOString();
        op.payload = { ...op.payload, deadlineMono: this.clock.monoNow() + patch.deadlineInMs, deadlineBootId: this.clock.bootId() };
      }
    }
    if (TERMINAL_OPERATION_STATUSES.includes(op.status) && !op.finishedAt) op.finishedAt = now;
    op.updatedAt = now;
    this.repo.save(op);
    this.bus.publish('operation.updated', this.toDto(op));
    return op;
  }

  finish(id: string, status: Extract<OperationStatus, 'succeeded' | 'failed' | 'rolled_back' | 'interrupted'>, patch: OperationPatch = {}): Operation {
    return this.update(id, { ...patch, status });
  }

  active(type?: OperationType): Operation[] {
    return this.repo.findByStatus(ACTIVE, type);
  }

  recent(limit = 20): OperationDto[] {
    return this.repo.listRecent(limit).map((op) => this.toDto(op));
  }

  /**
   * Called at startup: anything that was running when the process died is marked as
   * interrupted. Operations awaiting confirmation are handled by their owning service.
   */
  recoverOnStartup(): Operation[] {
    const stale = this.repo.findByStatus(['pending', 'running']);
    for (const op of stale) {
      this.logger.warn('Marking interrupted operation', { id: op.id, type: op.type, stage: op.stage });
      this.update(op.id, { status: 'interrupted', message: 'The operation was interrupted by a restart.', errorCode: 'INTERRUPTED' });
    }
    this.repo.prune(200);
    return stale;
  }

  toDto(op: Operation): OperationDto {
    return {
      id: op.id,
      type: op.type,
      status: op.status,
      stage: op.stage,
      message: op.message,
      errorCode: op.errorCode,
      history: op.history,
      result: op.result,
      deadlineAt: op.deadlineAt,
      remainingSeconds: op.deadlineAt === null ? null : (() => {
        const ms = this.remainingMs(op);
        return ms === null ? null : Math.ceil(ms / 1000);
      })(),
      createdAt: op.createdAt,
      updatedAt: op.updatedAt,
      finishedAt: op.finishedAt,
    };
  }
}
