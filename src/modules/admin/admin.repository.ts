import { OfferStatus, OrderStatus, OutboxStatus, Role } from '@prisma/client';
import { prisma } from '../../database/prisma';

export interface SeedUserRow {
  id: string;
  email: string;
  passwordHash: string;
  name: string;
  role: Role;
}

export interface SeedCustomerRow {
  id: string;
  userId: string;
}

export interface SeedRestaurantRow {
  id: string;
  userId: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
}

export interface SeedMenuItemRow {
  id: string;
  restaurantId: string;
  name: string;
  price: number;
}

export interface SeedRiderRow {
  id: string;
  userId: string;
  capacity: number;
  isOnline: boolean;
  lastSeenAt: Date;
}

export class AdminRepository {
  async getOperationalMetrics() {
    const [ordersByStatus, onlineRiders, pendingOffers, pendingOutbox] = await Promise.all([
      prisma.order.groupBy({
        by: ['status'],
        _count: { _all: true },
      }),
      prisma.rider.count({ where: { isOnline: true } }),
      prisma.dispatchOffer.count({ where: { status: OfferStatus.PENDING } }),
      prisma.outboxEvent.count({ where: { status: OutboxStatus.PENDING } }),
    ]);

    return {
      ordersByStatus: Object.fromEntries(
        ordersByStatus.map((g) => [g.status, g._count._all]),
      ) as Partial<Record<OrderStatus, number>>,
      onlineRiders,
      pendingOffers,
      pendingOutbox,
    };
  }

  async bulkCreateEvalActors(params: {
    users: SeedUserRow[];
    customers: SeedCustomerRow[];
    restaurants: SeedRestaurantRow[];
    menuItems: SeedMenuItemRow[];
    riders: SeedRiderRow[];
  }): Promise<void> {
    await prisma.$transaction(async (tx) => {
      if (params.users.length > 0) {
        await tx.user.createMany({ data: params.users });
      }
      if (params.customers.length > 0) {
        await tx.customer.createMany({ data: params.customers });
      }
      if (params.restaurants.length > 0) {
        await tx.restaurant.createMany({ data: params.restaurants });
      }
      if (params.menuItems.length > 0) {
        await tx.menuItem.createMany({ data: params.menuItems });
      }
      if (params.riders.length > 0) {
        await tx.rider.createMany({ data: params.riders });
      }
    });
  }

  async deleteEvalBatch(batchId: string): Promise<{ deletedUsers: number; deletedOrders: number }> {
    const users = await prisma.user.findMany({
      where: { email: { contains: `.${batchId}.` } },
      include: { customer: true, restaurant: true, rider: true },
    });
    if (users.length === 0) {
      return { deletedUsers: 0, deletedOrders: 0 };
    }

    const customerIds = users.map((u) => u.customer?.id).filter((id): id is string => Boolean(id));
    const actorIds = [
      ...customerIds,
      ...users.map((u) => u.restaurant?.id).filter((id): id is string => Boolean(id)),
      ...users.map((u) => u.rider?.id).filter((id): id is string => Boolean(id)),
    ];

    let deletedOrders = 0;
    if (customerIds.length > 0) {
      const orders = await prisma.order.findMany({
        where: { customerId: { in: customerIds } },
        select: { id: true },
      });
      const orderIds = orders.map((o) => o.id);
      if (orderIds.length > 0) {
        await prisma.paymentEvent.deleteMany({ where: { orderId: { in: orderIds } } });
        await prisma.outboxEvent.deleteMany({ where: { aggregateId: { in: orderIds } } });
        const delOrders = await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
        deletedOrders = delOrders.count;
      }
    }

    if (actorIds.length > 0) {
      await prisma.idempotencyKey.deleteMany({ where: { actorId: { in: actorIds } } });
    }

    const delUsers = await prisma.user.deleteMany({
      where: { email: { contains: `.${batchId}.` } },
    });
    return { deletedUsers: delUsers.count, deletedOrders };
  }
}

export const adminRepository = new AdminRepository();
