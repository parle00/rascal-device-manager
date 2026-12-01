import type { Request, Response } from 'express';
import type { ConnectBody, SavedNetworkPatchBody } from '../dto';
import { body, params } from '../middleware/validate';
import type { WifiService } from '../services/WifiService';
import { accepted, ok } from '../utils/response';
import { actorOf } from './helpers';

export class WifiController {
  constructor(private readonly wifi: WifiService) {}

  status = async (_req: Request, res: Response) => ok(res, await this.wifi.getStatus());
  networks = async (_req: Request, res: Response) => ok(res, await this.wifi.getNetworks());
  scan = (req: Request, res: Response) => accepted(res, this.wifi.startScan(actorOf(req)));
  connect = async (req: Request, res: Response) => accepted(res, await this.wifi.connect(body<ConnectBody>(req), actorOf(req)));
  disconnect = async (req: Request, res: Response) => accepted(res, await this.wifi.disconnect(actorOf(req)));
  saved = async (_req: Request, res: Response) => ok(res, await this.wifi.listSaved());
  recover = async (req: Request, res: Response) => ok(res, await this.wifi.recoverNow(actorOf(req)));
  acknowledgeRecoveryFailure = async (req: Request, res: Response) => {
    await this.wifi.acknowledgeGuardFailure(String((req.body as { id?: unknown } | undefined)?.id ?? ''), actorOf(req));
    ok(res, { acknowledged: true });
  };

  updateSaved = async (req: Request, res: Response) => {
    const { id } = params<{ id: number }>(req);
    ok(res, await this.wifi.updateSaved(id, body<SavedNetworkPatchBody>(req), actorOf(req)));
  };

  forgetSaved = async (req: Request, res: Response) => {
    const { id } = params<{ id: number }>(req);
    await this.wifi.forgetSaved(id, actorOf(req));
    ok(res, { deleted: true });
  };
}
