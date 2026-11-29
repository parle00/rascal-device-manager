import type { Request } from 'express';
import type { ActorContext } from '../services/AuditService';

export function actorOf(req: Request): ActorContext {
  return { actor: req.auth?.user.username ?? null, ip: req.clientIp };
}
