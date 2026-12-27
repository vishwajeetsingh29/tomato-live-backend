import { NotFoundError } from '../../utils/errors';
import { restaurantsRepository } from './restaurants.repository';
import type { CreateMenuItemInput } from './restaurants.validator';

export class RestaurantsService {
  async listRestaurants(page = 1, limit = 20) {
    const safeLimit = Math.min(Math.max(limit, 1), 100);
    const safePage = Math.max(page, 1);
    const skip = (safePage - 1) * safeLimit;
    const restaurants = await restaurantsRepository.listRestaurants(skip, safeLimit);
    return { restaurants, page: safePage, limit: safeLimit };
  }

  async getMenu(restaurantId: string) {
    const restaurant = await restaurantsRepository.findById(restaurantId);
    if (!restaurant) {
      throw new NotFoundError('Restaurant not found', 'RESTAURANT_NOT_FOUND');
    }
    const items = await restaurantsRepository.listMenuItems(restaurantId);
    return { restaurantId, items };
  }

  async addMenuItem(restaurantId: string, input: CreateMenuItemInput) {
    const restaurant = await restaurantsRepository.findById(restaurantId);
    if (!restaurant) {
      throw new NotFoundError('Restaurant not found', 'RESTAURANT_NOT_FOUND');
    }
    return restaurantsRepository.createMenuItem(restaurantId, input);
  }
}

export const restaurantsService = new RestaurantsService();
