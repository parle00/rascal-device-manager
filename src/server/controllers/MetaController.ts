import type { Request, Response } from 'express';
import type { AppMetaDto, HealthDto } from '@shared/types';
import type { AppConfig } from '../config/env';
import { APP_NAME, APP_VERSION } from '../config/version';
import type { ServerModule } from '../modules/types';
import { ok } from '../utils/response';

export class MetaController {
  constructor(
    private readonly config: AppConfig,
    private readonly modules: ServerModule[],
  ) {}

  health = (_req: Request, res: Response) => {
    const data: HealthDto = { status: 'ok', uptimeSeconds: Math.floor(process.uptime()), serverTime: new Date().toISOString() };
    res.setHeader('Cache-Control', 'no-store');
    ok(res, data);
  };

  meta = (_req: Request, res: Response) => {
    const data: AppMetaDto = {
      name: APP_NAME,
      version: APP_VERSION,
      deviceMode: this.config.deviceMode,
      systemChangesEnabled: this.config.deviceMode === 'mock' || this.config.linux.allowSystemChanges,
      modules: this.modules.map((m) => ({ id: m.id, name: m.name, enabled: true })),
      serverTime: new Date().toISOString(),
    };
    ok(res, data);
  };
}
