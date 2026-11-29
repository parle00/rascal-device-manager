import type { Request, Response } from 'express';
import type { LogsQuery } from '../dto';
import { query } from '../middleware/validate';
import type { DashboardService } from '../services/DashboardService';
import type { TimeSyncService } from '../services/TimeSyncService';
import type { SystemService } from '../services/SystemService';
import { accepted, ok } from '../utils/response';
import { actorOf } from './helpers';

export class SystemController {
  constructor(
    private readonly system: SystemService,
    private readonly dashboard: DashboardService,
    private readonly time?: TimeSyncService,
  ) {}

  timeStatus = async (_req: Request, res: Response) => ok(res, await this.time!.status());
  timeSync = async (_req: Request, res: Response) => {
    void this.time!.maybeSync('requested from the panel');
    ok(res, await this.time!.status());
  };

  info = async (_req: Request, res: Response) => ok(res, await this.system.getInfo());
  resources = async (_req: Request, res: Response) => ok(res, await this.system.getResources());
  services = async (_req: Request, res: Response) => ok(res, await this.system.getServices());
  logs = async (req: Request, res: Response) => ok(res, await this.system.getLogs(query<LogsQuery>(req)));
  reboot = async (req: Request, res: Response) => accepted(res, await this.system.reboot(actorOf(req)));
  shutdown = async (req: Request, res: Response) => accepted(res, await this.system.shutdown(actorOf(req)));
  summary = async (_req: Request, res: Response) => ok(res, await this.dashboard.summary());
}
