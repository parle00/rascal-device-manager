import type { RequestHandler } from 'express';
import type { z } from 'zod';
import { Errors } from '../utils/errors';

type Part = 'body' | 'query' | 'params';

/**
 * Validates a request part with Zod. Parsed values are exposed on `req.validated[part]`
 * (Express 5 makes req.query read-only, so we never mutate the original).
 */
export function validate(part: Part, schema: z.ZodType): RequestHandler {
  return (req, _res, next) => {
    const result = schema.safeParse(req[part] ?? {});
    if (!result.success) {
      const details = result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
      return next(Errors.validation(details[0]?.message ?? 'Invalid request', details));
    }
    req.validated[part] = result.data;
    next();
  };
}

export const body = <T>(req: { validated: { body?: unknown } }) => req.validated.body as T;
export const query = <T>(req: { validated: { query?: unknown } }) => req.validated.query as T;
export const params = <T>(req: { validated: { params?: unknown } }) => req.validated.params as T;
