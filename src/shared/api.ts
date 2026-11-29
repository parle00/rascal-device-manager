/**
 * Standard API envelope shared by the server and the client.
 *
 * Every endpoint returns either `ApiSuccess<T>` or `ApiFailure`.
 */

export interface ApiSuccess<T> {
  success: true;
  data: T;
  meta?: Record<string, unknown>;
}

export const ERROR_CODES = [
  'VALIDATION_ERROR',
  'BAD_REQUEST',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'CSRF_INVALID',
  'NOT_FOUND',
  'CONFLICT',
  'RATE_LIMITED',
  'INVALID_CREDENTIALS',
  'PASSWORD_CHANGE_REQUIRED',
  'OPERATION_IN_PROGRESS',
  'PROVIDER_ERROR',
  'SYSTEM_CHANGES_DISABLED',
  'NOT_SUPPORTED',
  'INTERNAL_ERROR',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ApiErrorBody {
  code: ErrorCode;
  message: string;
  details?: unknown;
  requestId?: string;
}

export interface ApiFailure {
  success: false;
  error: ApiErrorBody;
}

export type ApiResponse<T> = ApiSuccess<T> | ApiFailure;

export interface ValidationIssueDto {
  path: string;
  message: string;
}

/** Header used to transmit the per-session CSRF token. */
export const CSRF_HEADER = 'x-csrf-token';
