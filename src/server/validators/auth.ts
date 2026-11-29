import { z } from 'zod';
import { PASSWORD_MIN_LENGTH } from '../services/AuthService';

export const loginSchema = z.object({
  username: z.string().trim().min(1, 'Username is required').max(64),
  password: z.string().min(1, 'Password is required').max(256),
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required').max(256),
  newPassword: z
    .string()
    .min(PASSWORD_MIN_LENGTH, `Password must be at least ${PASSWORD_MIN_LENGTH} characters`)
    .max(128, 'Password must be at most 128 characters')
    .refine((v) => /[A-Za-z]/.test(v) && /[^A-Za-z]/.test(v), 'Use letters and at least one number or symbol'),
});
