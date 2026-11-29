import type { Response } from 'express';
import type { ApiSuccess } from '@shared/api';

export function ok<T>(res: Response, data: T, status = 200, meta?: Record<string, unknown>): void {
  const body: ApiSuccess<T> = meta ? { success: true, data, meta } : { success: true, data };
  res.status(status).json(body);
}

export function accepted<T>(res: Response, data: T): void {
  ok(res, data, 202);
}
