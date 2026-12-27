import type { Request, Response } from 'express';
import { getParam } from '../../validators/common';
import { dispatchService } from './dispatch.service';

export class DispatchController {
  async listOffers(req: Request, res: Response): Promise<void> {
    const riderId = getParam(req, 'id');
    const result = await dispatchService.getRiderOffers(riderId);
    res.status(200).json(result);
  }

  async acceptOffer(req: Request, res: Response): Promise<void> {
    const riderId = getParam(req, 'id');
    const offerId = getParam(req, 'offerId');
    const result = await dispatchService.acceptOffer(riderId, offerId);
    res.status(200).json(result);
  }
}

export const dispatchController = new DispatchController();
