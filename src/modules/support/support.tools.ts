import { OfferStatus, OrderStatus, PaymentStatus } from '@prisma/client';
import { env } from '../../config/env';
import { prisma } from '../../database/prisma';
import { estimateTravelSeconds, haversineDistanceKm } from '../../utils/geo';
import { trackingService, type TrackingSnapshot } from '../tracking/tracking.service';

export type DelayCategory =
  | 'ON_TRACK'
  | 'ORDER_DELIVERED'
  | 'ORDER_CANCELLED'
  | 'PAYMENT_PENDING'
  | 'RESTAURANT_ACCEPTANCE_DELAY'
  | 'RESTAURANT_PREP_DELAY'
  | 'DISPATCH_SEARCH_DELAY'
  | 'RIDER_OFFLINE_OR_STALE'
  | 'TRANSIT_DELAY';

export interface OrderContextData {
  orderId: string;
  customerId: string;
  restaurantId: string;
  restaurantName: string;
  restaurantLat: number;
  restaurantLng: number;
  riderId: string | null;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  estimatedPrepMinutes: number;
  deliveryLat: number;
  deliveryLng: number;
  deliveryAddress: string;
  createdAt: string;
  paidAt: string | null;
  acceptedAt: string | null;
  readyAt: string | null;
  pickedUpAt: string | null;
  deliveredAt: string | null;
  cancelledAt: string | null;
  cancellationReason: string | null;
}

export interface DispatchContextData {
  totalOffers: number;
  pendingOffers: number;
  expiredOffers: number;
  rejectedOffers: number;
  acceptedOffers: number;
  assignedRiderOnline: boolean | null;
  assignedRiderLastSeenAt: string | null;
}

export interface DelayClassification {
  category: DelayCategory;
  isDelayed: boolean;
  reasons: string[];
}

export async function getOrderContextTool(orderId: string): Promise<OrderContextData | null> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      restaurant: {
        select: { id: true, name: true, lat: true, lng: true },
      },
    },
  });
  if (!order) return null;

  return {
    orderId: order.id,
    customerId: order.customerId,
    restaurantId: order.restaurantId,
    restaurantName: order.restaurant.name,
    restaurantLat: order.restaurant.lat,
    restaurantLng: order.restaurant.lng,
    riderId: order.riderId,
    status: order.status,
    paymentStatus: order.paymentStatus,
    estimatedPrepMinutes: order.estimatedPrepMinutes,
    deliveryLat: order.deliveryLat,
    deliveryLng: order.deliveryLng,
    deliveryAddress: order.deliveryAddress,
    createdAt: order.createdAt.toISOString(),
    paidAt: order.paidAt?.toISOString() ?? null,
    acceptedAt: order.acceptedAt?.toISOString() ?? null,
    readyAt: order.readyAt?.toISOString() ?? null,
    pickedUpAt: order.pickedUpAt?.toISOString() ?? null,
    deliveredAt: order.deliveredAt?.toISOString() ?? null,
    cancelledAt: order.cancelledAt?.toISOString() ?? null,
    cancellationReason: order.cancellationReason,
  };
}

export async function getDispatchContextTool(orderId: string): Promise<DispatchContextData> {
  const [offers, order] = await Promise.all([
    prisma.dispatchOffer.findMany({
      where: { orderId },
      select: { status: true },
    }),
    prisma.order.findUnique({
      where: { id: orderId },
      include: {
        rider: {
          select: { isOnline: true, lastSeenAt: true },
        },
      },
    }),
  ]);

  let pendingOffers = 0;
  let expiredOffers = 0;
  let rejectedOffers = 0;
  let acceptedOffers = 0;

  for (const offer of offers) {
    if (offer.status === OfferStatus.PENDING) pendingOffers += 1;
    if (offer.status === OfferStatus.EXPIRED) expiredOffers += 1;
    if (offer.status === OfferStatus.REJECTED) rejectedOffers += 1;
    if (offer.status === OfferStatus.ACCEPTED) acceptedOffers += 1;
  }

  return {
    totalOffers: offers.length,
    pendingOffers,
    expiredOffers,
    rejectedOffers,
    acceptedOffers,
    assignedRiderOnline: order?.rider?.isOnline ?? null,
    assignedRiderLastSeenAt: order?.rider?.lastSeenAt?.toISOString() ?? null,
  };
}

export async function getTrackingContextTool(orderId: string): Promise<TrackingSnapshot | null> {
  return trackingService.getTrackingSnapshot(orderId);
}

export function classifyOrderDelay(params: {
  order: OrderContextData;
  dispatch: DispatchContextData;
  tracking: TrackingSnapshot | null;
  nowMs?: number;
}): DelayClassification {
  const nowMs = params.nowMs ?? Date.now();
  const { order, dispatch, tracking } = params;
  const reasons: string[] = [];

  if (order.status === OrderStatus.DELIVERED) {
    return {
      category: 'ORDER_DELIVERED',
      isDelayed: false,
      reasons: ['Order has already been delivered'],
    };
  }

  if (order.status === OrderStatus.CANCELLED) {
    return {
      category: 'ORDER_CANCELLED',
      isDelayed: false,
      reasons: [order.cancellationReason ?? 'Order was cancelled'],
    };
  }

  if (order.paymentStatus !== PaymentStatus.PAID) {
    return {
      category: 'PAYMENT_PENDING',
      isDelayed: true,
      reasons: [`Payment status is ${order.paymentStatus}; restaurant acceptance and dispatch are awaiting payment confirmation`],
    };
  }

  if (order.status === OrderStatus.PLACED) {
    const baseMs = new Date(order.paidAt ?? order.createdAt).getTime();
    const waitMinutes = (nowMs - baseMs) / 60000;
    if (waitMinutes > 5) {
      return {
        category: 'RESTAURANT_ACCEPTANCE_DELAY',
        isDelayed: true,
        reasons: [`Restaurant has not yet accepted the order after ${Math.round(waitMinutes)} minutes`],
      };
    }
    return {
      category: 'ON_TRACK',
      isDelayed: false,
      reasons: ['Order is awaiting restaurant confirmation'],
    };
  }

  if (order.riderId && tracking?.riderLocation && !tracking.riderLocation.online) {
    return {
      category: 'RIDER_OFFLINE_OR_STALE',
      isDelayed: true,
      reasons: ['Assigned rider location telemetry has gone offline or stale (>60s without ping)'],
    };
  }

  if (
    (order.status === OrderStatus.ACCEPTED || order.status === OrderStatus.READY) &&
    !order.riderId
  ) {
    const acceptedMs = new Date(order.acceptedAt ?? order.createdAt).getTime();
    const sinceAcceptMin = (nowMs - acceptedMs) / 60000;
    if (dispatch.expiredOffers >= 1 || sinceAcceptMin > 3) {
      reasons.push(
        `No rider assigned yet (${dispatch.expiredOffers} expired offers, ${dispatch.pendingOffers} pending)`,
      );
      return {
        category: 'DISPATCH_SEARCH_DELAY',
        isDelayed: true,
        reasons,
      };
    }
  }

  if (order.status === OrderStatus.ACCEPTED) {
    const acceptedMs = new Date(order.acceptedAt ?? order.createdAt).getTime();
    const prepElapsedMin = (nowMs - acceptedMs) / 60000;
    if (prepElapsedMin > order.estimatedPrepMinutes) {
      return {
        category: 'RESTAURANT_PREP_DELAY',
        isDelayed: true,
        reasons: [
          `Kitchen preparation has taken ${Math.round(prepElapsedMin)} minutes vs ${order.estimatedPrepMinutes} minute estimate`,
        ],
      };
    }
  }

  if (order.status === OrderStatus.PICKED_UP && order.pickedUpAt) {
    const restToCustKm = haversineDistanceKm(
      order.restaurantLat,
      order.restaurantLng,
      order.deliveryLat,
      order.deliveryLng,
    );
    const expectedTransitSec = estimateTravelSeconds(restToCustKm, env.AVERAGE_RIDER_SPEED_KMH);
    const elapsedSec = (nowMs - new Date(order.pickedUpAt).getTime()) / 1000;
    if (elapsedSec > expectedTransitSec + 300) {
      return {
        category: 'TRANSIT_DELAY',
        isDelayed: true,
        reasons: [
          `Transit elapsed ${Math.round(elapsedSec / 60)} minutes exceeds expected ${Math.max(1, Math.round(expectedTransitSec / 60))} minutes`,
        ],
      };
    }
  }

  return {
    category: 'ON_TRACK',
    isDelayed: false,
    reasons: ['Order is progressing within expected timelines'],
  };
}
