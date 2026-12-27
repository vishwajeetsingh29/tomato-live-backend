import type { Request, Response } from 'express';
import { supportService } from './support.service';
import type { SupportAskInput } from './support.validator';

export class SupportController {
  async ask(req: Request, res: Response): Promise<void> {
    const result = await supportService.ask(req.user!, req.body as SupportAskInput);
    res.status(200).json(result);
  }
}

export const supportController = new SupportController();
