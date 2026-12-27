import type { Request, Response } from 'express';
import { getParam } from '../../validators/common';
import { ridersService } from './riders.service';
import type { RiderLocationInput } from './riders.validator';

export class RidersController {
  async updateLocation(req: Request, res: Response): Promise<void> {
    const riderId = getParam(req, 'id');
    const result = await ridersService.ingestLocation(
      riderId,
      req.body as RiderLocationInput,
    );
    res.status(200).json(result);
  }

  async getStatus(req: Request, res: Response): Promise<void> {
    const riderId = getParam(req, 'id');
    const result = await ridersService.getLocationAndStatus(riderId);
    res.status(200).json(result);
  }
}

export const ridersController = new RidersController();
