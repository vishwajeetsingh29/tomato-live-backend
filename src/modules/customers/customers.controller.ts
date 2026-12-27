import type { Request, Response } from 'express';
import { customersService } from './customers.service';

export class CustomersController {
  async getMyOrders(req: Request, res: Response): Promise<void> {
    const page = Number(req.query.page ?? 1) || 1;
    const limit = Number(req.query.limit ?? 20) || 20;
    const result = await customersService.getCustomerOrders(req.user!.actorId, page, limit);
    res.status(200).json(result);
  }
}

export const customersController = new CustomersController();
