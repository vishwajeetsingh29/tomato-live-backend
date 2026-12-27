import { OfferStatus, OrderStatus, PaymentStatus, Role, type Prisma } from '@prisma/client';
import type { AuthUser } from '../../middleware/auth';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../../utils/errors';
import { haversineDistanceKm } from '../../utils/geo';
import { notifyOutboxCreated } from '../../queues/outbox-notifier';
import { publishOrderEvent } from '../../realtime/events';
import { removeActiveOrderForRider } from '../riders/riders.geo';
import {
  ordersRepository,
  type LockedOrderRow,
  type OrderWithDetails,
} from './orders.repository';
import type { CreateOrderInput, UpdateOrderStatusInput } from './orders.validator';

const NEXT_ALLOWED_STATUS: Record<OrderStatus, OrderStatus | null> = {
  [OrderStatus.PLACED]: OrderStatus.ACCEPTED,
  [OrderStatus.ACCEPTED]: OrderStatus.READY,
  [OrderStatus.READY]: OrderStatus.PICKED_UP,
  [OrderStatus.PICKED_UP]: OrderStatus.DELIVERED,
  [OrderStatus.DELIVERED]: null,
  [OrderStatus.CANCELLED]: null,
};

function assertCancelAllowed(order: LockedOrderRow, user: AuthUser): void {
  if (
    order.status === OrderStatus.DELIVERED ||
    order.status === OrderStatus.CANCELLED
  ) {
    throw new ConflictError(
      `Cannot cancel order in terminal status ${order.status}`,
      'INVALID_STATE_TRANSITION',
    );
  }

  if (user.role === Role.ADMIN) {
    return;
  }

  if (user.role === Role.CUSTOMER) {
    if (order.customer_id !== user.actorId) {
      throw new ForbiddenError('You do not own this order', 'FORBIDDEN');
    }
    if (order.status !== OrderStatus.PLACED && order.status !== OrderStatus.ACCEPTED) {
      throw new ConflictError(
        `Customer cannot cancel order once status is ${order.status}`,
        'CANCELLATION_NOT_ALLOWED',
      );
    }
    return;
  }

  if (user.role === Role.RESTAURANT) {
    if (order.restaurant_id !== user.actorId) {
      throw new ForbiddenError('You do not own this restaurant order', 'FORBIDDEN');
    }
    if (order.status === OrderStatus.PICKED_UP) {
      throw new ConflictError(
        'Restaurant cannot cancel order after rider pickup',
        'CANCELLATION_NOT_ALLOWED',
      );
    }
    return;
  }

  throw new ForbiddenError('Riders cannot cancel orders', 'FORBIDDEN');
}

function assertForwardTransitionAllowed(
  order: LockedOrderRow,
  nextStatus: OrderStatus,
  user: AuthUser,
): void {
  const expectedNext = NEXT_ALLOWED_STATUS[order.status];
  if (expectedNext !== nextStatus) {
    throw new ConflictError(
      `Invalid status transition from ${order.status} to ${nextStatus}`,
      'INVALID_STATE_TRANSITION',
    );
  }

  if (nextStatus === OrderStatus.ACCEPTED || nextStatus === OrderStatus.READY) {
    if (
      user.role !== Role.ADMIN &&
      (user.role !== Role.RESTAURANT || order.restaurant_id !== user.actorId)
    ) {
      throw new ForbiddenError(
        'Only the owning restaurant or admin can accept/prepare this order',
        'FORBIDDEN',
      );
    }
    if (nextStatus === OrderStatus.ACCEPTED && order.payment_status !== PaymentStatus.PAID) {
      throw new ConflictError(
        'Order cannot be accepted before payment is confirmed',
        'PAYMENT_REQUIRED',
      );
    }
    return;
  }

  if (nextStatus === OrderStatus.PICKED_UP || nextStatus === OrderStatus.DELIVERED) {
    if (!order.rider_id) {
      throw new ConflictError(
        'Order has no assigned rider',
        'NO_RIDER_ASSIGNED',
      );
    }
    if (
      user.role !== Role.ADMIN &&
      (user.role !== Role.RIDER || order.rider_id !== user.actorId)
    ) {
      throw new ForbiddenError(
        'Only the assigned rider or admin can mark pickup/delivery',
        'FORBIDDEN',
      );
    }
  }
}

async function decrementRiderLoadSafely(
  tx: Prisma.TransactionClient,
  riderId: string,
  decrementBy = 1,
): Promise<void> {
  await tx.$executeRaw`
    SELECT id FROM riders WHERE id = ${riderId}::uuid FOR UPDATE
  `;
  await tx.$executeRaw`
    UPDATE riders
    SET reserved_load = GREATEST(0, reserved_load - ${decrementBy}),
        updated_at = NOW()
    WHERE id = ${riderId}::uuid
  `;
}

export class OrdersService {
  async createOrder(user: AuthUser, input: CreateOrderInput): Promise<OrderWithDetails> {
    const customerId =
      user.role === Role.ADMIN && input.customerId ? input.customerId : user.actorId;

    const customer = await ordersRepository.findCustomerById(customerId);
    if (!customer) {
      throw new NotFoundError('Customer profile not found', 'CUSTOMER_NOT_FOUND');
    }

    const mergedQuantities = new Map<string, number>();
    for (const item of input.items) {
      mergedQuantities.set(
        item.menuItemId,
        (mergedQuantities.get(item.menuItemId) ?? 0) + item.quantity,
      );
    }

    const uniqueMenuItemIds = Array.from(mergedQuantities.keys());
    const restaurant = await ordersRepository.findRestaurantWithMenuItems(
      input.restaurantId,
      uniqueMenuItemIds,
    );
    if (!restaurant) {
      throw new NotFoundError('Restaurant not found', 'RESTAURANT_NOT_FOUND');
    }
    if (!restaurant.isOpen) {
      throw new ConflictError('Restaurant is currently closed', 'RESTAURANT_CLOSED');
    }

    const menuMap = new Map(restaurant.menuItems.map((m) => [m.id, m]));
    const orderItems: Array<{
      menuItemId: string;
      itemName: string;
      unitPrice: number;
      quantity: number;
      lineTotal: number;
    }> = [];

    let subtotal = 0;
    for (const [menuItemId, quantity] of mergedQuantities.entries()) {
      const menuItem = menuMap.get(menuItemId);
      if (!menuItem) {
        throw new BadRequestError(
          `Menu item ${menuItemId} does not belong to restaurant ${input.restaurantId}`,
          'INVALID_MENU_ITEM',
        );
      }
      if (!menuItem.isAvailable) {
        throw new ConflictError(
          `Menu item ${menuItem.name} is currently unavailable`,
          'MENU_ITEM_UNAVAILABLE',
        );
      }
      const lineTotal = menuItem.price * quantity;
      subtotal += lineTotal;
      orderItems.push({
        menuItemId: menuItem.id,
        itemName: menuItem.name,
        unitPrice: menuItem.price,
        quantity,
        lineTotal,
      });
    }

    const distanceKm = haversineDistanceKm(
      restaurant.lat,
      restaurant.lng,
      input.deliveryLat,
      input.deliveryLng,
    );
    const deliveryFee = 2500 + Math.round(distanceKm * 500);
    const tax = Math.round(subtotal * 0.05);
    const total = subtotal + deliveryFee + tax;

    return ordersRepository.createOrderWithItemsAndPayment({
      customerId,
      restaurantId: restaurant.id,
      subtotal,
      deliveryFee,
      tax,
      total,
      deliveryLat: input.deliveryLat,
      deliveryLng: input.deliveryLng,
      deliveryAddress: input.deliveryAddress,
      estimatedPrepMinutes: restaurant.avgPrepMinutes,
      items: orderItems,
    });
  }

  async getOrder(orderId: string, user: AuthUser): Promise<OrderWithDetails> {
    const order = await ordersRepository.findOrderByIdWithDetails(orderId);
    if (!order) {
      throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
    }

    if (user.role === Role.ADMIN) {
      return order;
    }
    if (user.role === Role.CUSTOMER && order.customerId === user.actorId) {
      return order;
    }
    if (user.role === Role.RESTAURANT && order.restaurantId === user.actorId) {
      return order;
    }
    if (user.role === Role.RIDER) {
      if (order.riderId === user.actorId) {
        return order;
      }
      const hasOffer = await ordersRepository.hasPendingOfferForRider(order.id, user.actorId);
      if (hasOffer) {
        return order;
      }
    }

    throw new ForbiddenError('You do not have access to this order', 'FORBIDDEN');
  }

  async updateOrderStatus(
    orderId: string,
    user: AuthUser,
    input: UpdateOrderStatusInput,
  ): Promise<OrderWithDetails> {
    const result = await ordersRepository.transitionOrderInTx(orderId, async (tx, locked) => {
      if (!locked) {
        throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
      }

      const now = new Date();
      let outboxEventId: string | undefined;

      if (input.status === OrderStatus.CANCELLED) {
        assertCancelAllowed(locked, user);

        const pendingOffers = await tx.dispatchOffer.findMany({
          where: { orderId: locked.id, status: OfferStatus.PENDING },
          select: { id: true, riderId: true },
        });

        const riderReleaseCounts = new Map<string, number>();
        for (const offer of pendingOffers) {
          riderReleaseCounts.set(offer.riderId, (riderReleaseCounts.get(offer.riderId) ?? 0) + 1);
        }
        if (locked.rider_id) {
          riderReleaseCounts.set(
            locked.rider_id,
            (riderReleaseCounts.get(locked.rider_id) ?? 0) + 1,
          );
        }

        const sortedRiderIds = Array.from(riderReleaseCounts.keys()).sort();
        for (const rId of sortedRiderIds) {
          await decrementRiderLoadSafely(tx, rId, riderReleaseCounts.get(rId)!);
        }

        if (pendingOffers.length > 0) {
          await tx.dispatchOffer.updateMany({
            where: { orderId: locked.id, status: OfferStatus.PENDING },
            data: { status: OfferStatus.CANCELLED, respondedAt: now },
          });
        }

        const updated = await tx.order.update({
          where: { id: locked.id },
          data: {
            status: OrderStatus.CANCELLED,
            cancelledAt: now,
            cancellationReason: input.reason ?? `Cancelled by ${user.role}`,
            paymentStatus:
              locked.payment_status === PaymentStatus.PAID
                ? PaymentStatus.REFUNDED
                : locked.payment_status,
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
        return { order: updated };
      }

      assertForwardTransitionAllowed(locked, input.status, user);

      const updateData: Prisma.OrderUpdateInput = {
        status: input.status,
      };

      if (input.status === OrderStatus.ACCEPTED) {
        updateData.acceptedAt = now;
        outboxEventId = await ordersRepository.createDispatchOutboxEvent(tx, locked.id);
      } else if (input.status === OrderStatus.READY) {
        updateData.readyAt = now;
      } else if (input.status === OrderStatus.PICKED_UP) {
        updateData.pickedUpAt = now;
      } else if (input.status === OrderStatus.DELIVERED) {
        updateData.deliveredAt = now;
        if (locked.rider_id) {
          await decrementRiderLoadSafely(tx, locked.rider_id, 1);
        }
      }

      const updated = await tx.order.update({
        where: { id: locked.id },
        data: updateData,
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

      return { order: updated, outboxEventId };
    });

    if (result.outboxEventId) {
      await notifyOutboxCreated(result.outboxEventId);
    }

    if (
      result.order.riderId &&
      (result.order.status === OrderStatus.DELIVERED ||
        result.order.status === OrderStatus.CANCELLED)
    ) {
      await removeActiveOrderForRider(result.order.riderId, result.order.id).catch(
        () => undefined,
      );
    }

    await publishOrderEvent({
      type: 'ORDER_STATUS_UPDATED',
      orderId: result.order.id,
      status: result.order.status,
      riderId: result.order.riderId,
      timestamp: new Date().toISOString(),
    });

    return result.order;
  }
}

export const ordersService = new OrdersService();
