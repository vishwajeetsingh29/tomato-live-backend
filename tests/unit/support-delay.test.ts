import { describe, expect, it } from 'vitest';
import { OrderStatus, PaymentStatus } from '@prisma/client';
import {
  classifyOrderDelay,
  type DispatchContextData,
  type OrderContextData,
} from '../../src/modules/support/support.tools';
import type { TrackingSnapshot } from '../../src/modules/tracking/tracking.service';

const baseTime = new Date('2026-12-26T12:00:00.000Z').getTime();

function makeOrder(overrides: Partial<OrderContextData> = {}): OrderContextData {
  return {
    orderId: '11111111-1111-4111-8111-111111111111',
    customerId: 'c1',
    restaurantId: 'r1',
    restaurantName: 'Spice Garden',
    restaurantLat: 12.9716,
    restaurantLng: 77.5946,
    riderId: null,
    status: OrderStatus.ACCEPTED,
    paymentStatus: PaymentStatus.PAID,
    estimatedPrepMinutes: 15,
    deliveryLat: 12.9816,
    deliveryLng: 77.5946,
    deliveryAddress: 'Indiranagar',
    createdAt: new Date(baseTime).toISOString(),
    paidAt: new Date(baseTime + 10_000).toISOString(),
    acceptedAt: new Date(baseTime + 20_000).toISOString(),
    readyAt: null,
    pickedUpAt: null,
    deliveredAt: null,
    cancelledAt: null,
    cancellationReason: null,
    ...overrides,
  };
}

function makeDispatch(overrides: Partial<DispatchContextData> = {}): DispatchContextData {
  return {
    totalOffers: 0,
    pendingOffers: 0,
    expiredOffers: 0,
    rejectedOffers: 0,
    acceptedOffers: 0,
    assignedRiderOnline: null,
    assignedRiderLastSeenAt: null,
    ...overrides,
  };
}

function makeTracking(online = true): TrackingSnapshot {
  return {
    orderId: '11111111-1111-4111-8111-111111111111',
    status: OrderStatus.ACCEPTED,
    riderId: 'rider-1',
    riderLocation: {
      lat: 12.972,
      lng: 77.595,
      online,
      lastSeenAt: new Date(baseTime).toISOString(),
    },
    distanceKm: 1.2,
    etaSeconds: 300,
    estimatedArrivalAt: new Date(baseTime + 300_000).toISOString(),
    updatedAt: new Date(baseTime).toISOString(),
  };
}

describe('AI support delay classification unit tests', () => {
  it('classifies unpaid orders as PAYMENT_PENDING', () => {
    const res = classifyOrderDelay({
      order: makeOrder({ status: OrderStatus.PLACED, paymentStatus: PaymentStatus.PENDING }),
      dispatch: makeDispatch(),
      tracking: null,
      nowMs: baseTime + 60_000,
    });
    expect(res.category).toBe('PAYMENT_PENDING');
    expect(res.isDelayed).toBe(true);
  });

  it('classifies expired offers without rider as DISPATCH_SEARCH_DELAY', () => {
    const res = classifyOrderDelay({
      order: makeOrder({ status: OrderStatus.ACCEPTED, riderId: null }),
      dispatch: makeDispatch({ totalOffers: 2, expiredOffers: 2 }),
      tracking: null,
      nowMs: baseTime + 120_000,
    });
    expect(res.category).toBe('DISPATCH_SEARCH_DELAY');
    expect(res.isDelayed).toBe(true);
  });

  it('classifies long kitchen prep as RESTAURANT_PREP_DELAY', () => {
    const res = classifyOrderDelay({
      order: makeOrder({ status: OrderStatus.ACCEPTED, riderId: 'rider-1', estimatedPrepMinutes: 10 }),
      dispatch: makeDispatch({ acceptedOffers: 1, assignedRiderOnline: true }),
      tracking: makeTracking(true),
      nowMs: baseTime + 20 * 60_000,
    });
    expect(res.category).toBe('RESTAURANT_PREP_DELAY');
    expect(res.isDelayed).toBe(true);
  });

  it('classifies stale rider GPS as RIDER_OFFLINE_OR_STALE', () => {
    const res = classifyOrderDelay({
      order: makeOrder({ status: OrderStatus.PICKED_UP, riderId: 'rider-1', pickedUpAt: new Date(baseTime + 30_000).toISOString() }),
      dispatch: makeDispatch({ acceptedOffers: 1, assignedRiderOnline: false }),
      tracking: makeTracking(false),
      nowMs: baseTime + 120_000,
    });
    expect(res.category).toBe('RIDER_OFFLINE_OR_STALE');
    expect(res.isDelayed).toBe(true);
  });

  it('classifies healthy active orders as ON_TRACK', () => {
    const res = classifyOrderDelay({
      order: makeOrder({ status: OrderStatus.PICKED_UP, riderId: 'rider-1', pickedUpAt: new Date(baseTime + 30_000).toISOString() }),
      dispatch: makeDispatch({ acceptedOffers: 1, assignedRiderOnline: true }),
      tracking: makeTracking(true),
      nowMs: baseTime + 90_000,
    });
    expect(res.category).toBe('ON_TRACK');
    expect(res.isDelayed).toBe(false);
  });
});
