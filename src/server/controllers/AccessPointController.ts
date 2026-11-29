import type { Request, Response } from 'express';
import type { ApConfigPatchBody } from '../dto';
import { body } from '../middleware/validate';
import type { AccessPointService } from '../services/AccessPointService';
import { accepted, ok } from '../utils/response';
import { actorOf } from './helpers';

export class AccessPointController {
  constructor(private readonly ap: AccessPointService) {}

  status = async (_req: Request, res: Response) => ok(res, await this.ap.getStatus());
  config = async (_req: Request, res: Response) => ok(res, await this.ap.getConfig());
  clients = async (_req: Request, res: Response) => ok(res, await this.ap.getClients());
  radio = async (req: Request, res: Response) => ok(res, await this.ap.radioCapabilities(req.query.fresh === 'true'));
  updateConfig = async (req: Request, res: Response) => accepted(res, await this.ap.updateConfig(body<ApConfigPatchBody>(req), actorOf(req)));

  confirm = async (req: Request, res: Response) => {
    await this.ap.confirm(actorOf(req));
    ok(res, { confirmed: true });
  };

  revert = async (req: Request, res: Response) => {
    await this.ap.revert(actorOf(req));
    ok(res, { reverted: true });
  };

  clearQuarantine = async (req: Request, res: Response) => {
    const raw = (req.body as { channel?: unknown } | undefined)?.channel;
    const channel = raw === 'all' ? 'all' : Number(raw);
    await this.ap.clearDfsQuarantine(channel, actorOf(req));
    ok(res, { cleared: channel });
  };

  diagnostics = async (_req: Request, res: Response) => ok(res, await this.ap.listDiagnostics());
  diagnostic = async (req: Request, res: Response) => ok(res, { name: req.params.name, text: await this.ap.readDiagnostic(String(req.params.name), actorOf(req)) });
  collectDiagnostics = async (req: Request, res: Response) => ok(res, await this.ap.collectDiagnostics(actorOf(req)));
}
