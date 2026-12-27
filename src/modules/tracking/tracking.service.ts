import { OrderStatus, Role } from '@prisma/client';
import { env } from '../../config/env';
import type { AuthUser } from '../../middleware/auth';
import { ForbiddenError, NotFoundError } from '../../utils/errors';
import { estimateTravelSeconds, haversineDistanceKm } from '../../utils/geo';
import { ordersRepository } from '../orders/orders.repository';
import { getRiderLocationRedis } from '../riders/riders.geo';

export interface TrackingSnapshot {
  orderId: string;
  status: OrderStatus;
  riderId: string | null;
  riderLocation: {
    lat: number;
    lng: number;
    online: boolean;
    lastSeenAt: string;
  } | null;
  distanceKm: number;
  etaSeconds: number;
  estimatedArrivalAt: string;
  updatedAt: string;
}

export class TrackingService {
  async assertTrackAccess(orderId: string, user: AuthUser): Promise<void> {
    const order = await ordersRepository.findOrderByIdWithDetails(orderId);
    if (!order) {
      throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
    }

    if (user.role === Role.ADMIN) return;
    if (user.role === Role.CUSTOMER && order.customerId === user.actorId) return;
    if (user.role === Role.RESTAURANT && order.restaurantId === user.actorId) return;
    if (user.role === Role.RIDER && order.riderId === user.actorId) return;

    throw new ForbiddenError('You do not have permission to track this order', 'FORBIDDEN');
  }

  async getTrackingSnapshot(orderId: string): Promise<TrackingSnapshot | null> {
    const order = await ordersRepository.findOrderByIdWithDetails(orderId);
    if (!order) {
      return null;
    }

    const nowMs = Date.now();
    const riderMeta = order.riderId ? await getRiderLocationRedis(order.riderId, nowMs) : null;
    const riderLocation = riderMeta
      ? {
          lat: riderMeta.lat,
          lng: riderMeta.lng,
          online: riderMeta.online,
          lastSeenAt: new Date(riderMeta.lastSeenMs).toISOString(),
        }
      : null;

    let distanceKm = 0;
    let etaSeconds = 0;
    const speedKmh = env.AVERAGE_RIDER_SPEED_KMH;

    if (
      order.status !== OrderStatus.DELIVERED &&
      order.status !== OrderStatus.CANCELLED
    ) {
      const restToCustomerKm = haversineDistanceKm(
        order.restaurant.lat,
        order.restaurant.lng,
        order.deliveryLat,
        order.deliveryLng,
      );

      let prepRemainingSec = 0;
      if (order.status === OrderStatus.PLACED || order.status === OrderStatus.ACCEPTED) {
        const prepStartMs = (order.acceptedAt ?? order.createdAt).getTime();
        const prepTargetMs = prepStartMs + order.estimatedPrepMinutes * 60 * 1000;
        prepRemainingSec = Math.max(0, Math.round((prepTargetMs - nowMs) / 1000));
      }

      if (order.status === OrderStatus.PICKED_UP && riderLocation) {
        distanceKm = haversineDistanceKm(
          riderLocation.lat,
          riderLocation.lng,
          order.deliveryLat,
          order.deliveryLng,
        );
        etaSeconds = estimateTravelSeconds(distanceKm, speedKmh);
      } else if (riderLocation) {
        const riderToRestKm = haversineDistanceKm(
          riderLocation.lat,
          riderLocation.lng,
          order.restaurant.lat,
          order.restaurant.lng,
        );
        distanceKm = riderToRestKm + restToCustomerKm;
        const totalRiderTravelSec = estimateTravelSeconds(distanceKm, speedKmh);
        const prepPlusDeliverySec =
          prepRemainingSec + estimateTravelSeconds(restToCustomerKm, speedKmh);
        etaSeconds = Math.max(totalRiderTravelSec, prepPlusDeliverySec);
      } else {
        distanceKm = restToCustomerKm;
        etaSeconds = prepRemainingSec + estimateTravelSeconds(restToCustomerKm, speedKmh);
      }
    }

    const roundedDistanceKm = Math.round(distanceKm * 1000) / 1000;
    return {
      orderId: order.id,
      status: order.status,
      riderId: order.riderId,
      riderLocation,
      distanceKm: roundedDistanceKm,
      etaSeconds,
      estimatedArrivalAt: new Date(nowMs + etaSeconds * 1000).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    };
  }
}

export const trackingService = new TrackingService();
