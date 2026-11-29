import type { Request, Response } from 'express';
import { params } from '../middleware/validate';
import type { OperationService } from '../services/OperationService';
import { ok } from '../utils/response';

export class OperationController {
  constructor(private readonly operations: OperationService) {}

  get = (req: Request, res: Response) => ok(res, this.operations.getDto(params<{ id: string }>(req).id));

  list = (req: Request, res: Response) => {
    const activeOnly = req.query.active === 'true';
    ok(res, activeOnly ? this.operations.active().map((o) => this.operations.toDto(o)) : this.operations.recent(20));
  };
}
