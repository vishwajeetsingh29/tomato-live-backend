import {
  OfferStatus,
  OrderStatus,
  OutboxStatus,
  PaymentStatus,
  type Prisma,
} from '@prisma/client';
import { prisma } from '../../database/prisma';

export type OrderWithDetails = Prisma.OrderGetPayload<{
  include: {
    items: true;
    restaurant: {
      select: {
        id: true;
        name: true;
        lat: true;
        lng: true;
        address: true;
        avgPrepMinutes: true;
      };
    };
  };
}>;

export interface LockedOrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
}

export class OrdersRepository {
  async findRestaurantWithMenuItems(restaurantId: string, menuItemIds: string[]) {
    return prisma.restaurant.findUnique({
      where: { id: restaurantId },
      include: {
        menuItems: {
          where: {
            id: { in: menuItemIds },
          },
        },
      },
    });
  }

  async findCustomerById(customerId: string) {
    return prisma.customer.findUnique({ where: { id: customerId } });
  }

  async createOrderWithItemsAndPayment(params: {
    customerId: string;
    restaurantId: string;
    subtotal: number;
    deliveryFee: number;
    tax: number;
    total: number;
    deliveryLat: number;
    deliveryLng: number;
    deliveryAddress: string;
    estimatedPrepMinutes: number;
    items: Array<{
      menuItemId: string;
      itemName: string;
      unitPrice: number;
      quantity: number;
      lineTotal: number;
    }>;
  }): Promise<OrderWithDetails> {
    return prisma.$transaction(async (tx) => {
      const order = await tx.order.create({
        data: {
          customerId: params.customerId,
          restaurantId: params.restaurantId,
          status: OrderStatus.PLACED,
          paymentStatus: PaymentStatus.PENDING,
          subtotal: params.subtotal,
          deliveryFee: params.deliveryFee,
          tax: params.tax,
          total: params.total,
          deliveryLat: params.deliveryLat,
          deliveryLng: params.deliveryLng,
          deliveryAddress: params.deliveryAddress,
          estimatedPrepMinutes: params.estimatedPrepMinutes,
          items: {
            create: params.items,
          },
          payment: {
            create: {
              amount: params.total,
              status: PaymentStatus.PENDING,
            },
          },
        },
        include: {
          items: true,
          restaurant: {
            select: {
              id: true,
              name: true,
              lat: true,
              lng: true,
              address: true,
              avgPrepMinutes: true,
            },
          },
        },
      });
      return order;
    });
  }

  async findOrderByIdWithDetails(orderId: string): Promise<OrderWithDetails | null> {
    return prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: true,
        restaurant: {
          select: {
            id: true,
            name: true,
            lat: true,
            lng: true,
            address: true,
            avgPrepMinutes: true,
          },
        },
      },
    });
  }

  async hasPendingOfferForRider(orderId: string, riderId: string): Promise<boolean> {
    const offer = await prisma.dispatchOffer.findFirst({
      where: {
        orderId,
        riderId,
        status: OfferStatus.PENDING,
        expiresAt: { gt: new Date() },
      },
      select: { id: true },
    });
    return offer !== null;
  }

  async lockOrderForUpdate(
    tx: Prisma.TransactionClient,
    orderId: string,
  ): Promise<LockedOrderRow | null> {
    const rows = await tx.$queryRaw<LockedOrderRow[]>`
      SELECT id, customer_id, restaurant_id, rider_id, status, payment_status, total
      FROM orders
      WHERE id = ${orderId}::uuid
      FOR UPDATE
    `;
    return rows[0] ?? null;
  }

  async transitionOrderInTx(
    orderId: string,
    fn: (tx: Prisma.TransactionClient, locked: LockedOrderRow) => Promise<{
      order: OrderWithDetails;
      outboxEventId?: string;
    }>,
  ) {
    return prisma.$transaction(async (tx) => {
      const locked = await this.lockOrderForUpdate(tx, orderId);
      return fn(tx, locked as LockedOrderRow);
    });
  }

  async createDispatchOutboxEvent(tx: Prisma.TransactionClient, orderId: string): Promise<string> {
    const event = await tx.outboxEvent.create({
      data: {
        aggregateType: 'ORDER',
        aggregateId: orderId,
        eventType: 'DISPATCH_ORDER',
        payload: { orderId, attemptNumber: 1 },
        status: OutboxStatus.PENDING,
      },
      select: { id: true },
    });
    return event.id;
  }
}

export const ordersRepository = new OrdersRepository();
