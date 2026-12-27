import type { Request, Response } from 'express';
import { getParam } from '../../validators/common';
import { adminService } from './admin.service';
import type { EvalActorsInput } from './admin.validator';

export class AdminController {
  async metrics(_req: Request, res: Response): Promise<void> {
    const data = await adminService.getMetrics();
    res.status(200).json(data);
  }

  async seedEvalActors(req: Request, res: Response): Promise<void> {
    const result = await adminService.seedEvalActors(req.body as EvalActorsInput);
    res.status(201).json(result);
  }

  async cleanupEvalBatch(req: Request, res: Response): Promise<void> {
    const batchId = getParam(req, 'batchId');
    const result = await adminService.cleanupEvalBatch(batchId);
    res.status(200).json(result);
  }
}

export const adminController = new AdminController();
