import type { Request, Response } from 'express';
import { getParam } from '../../validators/common';
import { restaurantsService } from './restaurants.service';
import type { CreateMenuItemInput } from './restaurants.validator';

export class RestaurantsController {
  async list(req: Request, res: Response): Promise<void> {
    const page = Number(req.query.page ?? 1) || 1;
    const limit = Number(req.query.limit ?? 20) || 20;
    const data = await restaurantsService.listRestaurants(page, limit);
    res.status(200).json(data);
  }

  async getMenu(req: Request, res: Response): Promise<void> {
    const restaurantId = getParam(req, 'id');
    const data = await restaurantsService.getMenu(restaurantId);
    res.status(200).json(data);
  }

  async addMenuItem(req: Request, res: Response): Promise<void> {
    const restaurantId = getParam(req, 'id');
    const item = await restaurantsService.addMenuItem(
      restaurantId,
      req.body as CreateMenuItemInput,
    );
    res.status(201).json(item);
  }
}

export const restaurantsController = new RestaurantsController();
