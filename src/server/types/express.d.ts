import type { AuthenticatedContext } from '../services/AuthService';

declare global {
  namespace Express {
    interface Request {
      requestId: string;
      clientIp: string | null;
      auth?: AuthenticatedContext;
      validated: { body?: unknown; query?: unknown; params?: unknown };
    }
  }
}

export {};
