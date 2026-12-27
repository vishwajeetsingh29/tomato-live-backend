import type { MenuItem, Restaurant } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { CreateMenuItemInput } from './restaurants.validator';

export class RestaurantsRepository {
  async listRestaurants(skip: number, take: number): Promise<Restaurant[]> {
    return prisma.restaurant.findMany({
      skip,
      take,
      orderBy: { createdAt: 'asc' },
    });
  }

  async findById(id: string): Promise<Restaurant | null> {
    return prisma.restaurant.findUnique({ where: { id } });
  }

  async listMenuItems(restaurantId: string): Promise<MenuItem[]> {
    return prisma.menuItem.findMany({
      where: { restaurantId },
      orderBy: { createdAt: 'asc' },
    });
  }

  async createMenuItem(restaurantId: string, input: CreateMenuItemInput): Promise<MenuItem> {
    return prisma.menuItem.create({
      data: {
        restaurantId,
        name: input.name,
        description: input.description,
        price: input.price,
        isAvailable: input.isAvailable,
      },
    });
  }
}

export const restaurantsRepository = new RestaurantsRepository();
