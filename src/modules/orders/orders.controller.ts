import type { Request, Response } from 'express';
import { getParam } from '../../validators/common';
import { ordersService } from './orders.service';
import type { CreateOrderInput, UpdateOrderStatusInput } from './orders.validator';

export class OrdersController {
  async createOrder(req: Request): Promise<{ statusCode: number; body: unknown }> {
    const order = await ordersService.createOrder(
      req.user!,
      req.body as CreateOrderInput,
    );
    return { statusCode: 201, body: order };
  }

  async updateStatus(req: Request): Promise<{ statusCode: number; body: unknown }> {
    const orderId = getParam(req, 'id');
    const order = await ordersService.updateOrderStatus(
      orderId,
      req.user!,
      req.body as UpdateOrderStatusInput,
    );
    return { statusCode: 200, body: order };
  }

  async getOrder(req: Request, res: Response): Promise<void> {
    const orderId = getParam(req, 'id');
    const order = await ordersService.getOrder(orderId, req.user!);
    res.status(200).json(order);
  }
}

export const ordersController = new OrdersController();
