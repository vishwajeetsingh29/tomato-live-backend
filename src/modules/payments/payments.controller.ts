import type { Request, Response } from 'express';
import { paymentsService } from './payments.service';

export class PaymentsController {
  async webhook(req: Request, res: Response): Promise<void> {
    const rawBody = req.body as Buffer;
    const signatureHeader = req.header('x-signature');
    const result = await paymentsService.handleWebhook({
      rawBody,
      signatureHeader,
    });
    res.status(200).json(result);
  }
}

export const paymentsController = new PaymentsController();
