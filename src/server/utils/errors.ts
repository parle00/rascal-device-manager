import type { ErrorCode } from '@shared/api';

export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ErrorCode,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const Errors = {
  badRequest: (message: string, details?: unknown) => new AppError(400, 'BAD_REQUEST', message, details),
  validation: (message: string, details?: unknown) => new AppError(400, 'VALIDATION_ERROR', message, details),
  unauthorized: (message = 'Authentication required') => new AppError(401, 'UNAUTHORIZED', message),
  invalidCredentials: () => new AppError(401, 'INVALID_CREDENTIALS', 'Invalid username or password'),
  forbidden: (message = 'You are not allowed to perform this action') => new AppError(403, 'FORBIDDEN', message),
  csrf: () => new AppError(403, 'CSRF_INVALID', 'Security token is missing or invalid. Please reload the page.'),
  passwordChangeRequired: () =>
    new AppError(403, 'PASSWORD_CHANGE_REQUIRED', 'You must change the initial password before continuing'),
  notFound: (message = 'Resource not found') => new AppError(404, 'NOT_FOUND', message),
  conflict: (message: string, details?: unknown) => new AppError(409, 'CONFLICT', message, details),
  /** `operationId` is only exposed when it is a real, pollable operation (UUID). */
  operationInProgress: (holder: string | null) =>
    new AppError(409, 'OPERATION_IN_PROGRESS', 'Another network operation is in progress. Please wait for it to finish.', {
      operationId: holder && /^[0-9a-f-]{36}$/i.test(holder) ? holder : null,
      holder: holder && !/^[0-9a-f-]{36}$/i.test(holder) ? holder : undefined,
    }),
  rateLimited: (retryAfterSeconds: number) =>
    new AppError(429, 'RATE_LIMITED', `Too many attempts. Try again in ${retryAfterSeconds} seconds.`, { retryAfterSeconds }),
  notSupported: (message: string) => new AppError(422, 'NOT_SUPPORTED', message),
  systemChangesDisabled: () =>
    new AppError(
      403,
      'SYSTEM_CHANGES_DISABLED',
      'System changes are disabled. Set LINUX_ALLOW_SYSTEM_CHANGES=true to allow the panel to modify the device.',
    ),
  provider: (message: string, details?: unknown) => new AppError(502, 'PROVIDER_ERROR', message, details),
  internal: (message = 'An unexpected error occurred') => new AppError(500, 'INTERNAL_ERROR', message),
};
