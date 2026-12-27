import type { Request, Response } from 'express';
import { sseManager } from '../../realtime/sse.manager';
import { getParam } from '../../validators/common';
import { trackingService } from './tracking.service';

export class TrackingController {
  async streamOrderTracking(req: Request, res: Response): Promise<void> {
    const orderId = getParam(req, 'id');
    await trackingService.assertTrackAccess(orderId, req.user!);
    await sseManager.attachStream(orderId, req, res);
  }
}

export const trackingController = new TrackingController();
