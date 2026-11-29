import { z } from 'zod';

export const logsQuerySchema = z.object({
  source: z
    .string()
    .regex(/^[A-Za-z0-9@_.:-]{1,64}$/)
    .optional(),
  level: z.enum(['debug', 'info', 'warn', 'error']).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional().default(200),
});

export const powerActionSchema = z.object({ confirm: z.literal(true) }).strict();
