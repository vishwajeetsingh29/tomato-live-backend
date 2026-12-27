import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/app';
import { env } from '../../src/config/env';
import { prisma, disconnectPrisma } from '../../src/database/prisma';
import { disconnectRedis, getRedisClient } from '../../src/database/redis';
import {
  RIDERS_GEO_KEY,
  RIDERS_LAST_SEEN_ZSET,
  riderMetaKey,
  riderOnlineKey,
} from '../../src/modules/riders/riders.geo';
import { closeDispatchQueue } from '../../src/queues/dispatch.queue';
import { startDispatchWorker, type RunningDispatchWorker } from '../../src/workers/dispatch.worker';
import { computeWebhookHmacHex } from '../../src/utils/crypto';

const app = createApp();
const runSuffix = Date.now();

async function waitForCondition(
  check: () => Promise<boolean>,
  timeoutMs = 5000,
  intervalMs = 50,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe('Asynchronous dispatch engine tests (M4)', () => {
  let workerHandle: RunningDispatchWorker;
  let customerToken = '';
  let restaurantToken = '';
  let restaurantId = '';
  let menuItemId = '';
  let rider1Token = '';
  let rider1Id = '';
  let rider2Token = '';
  let rider2Id = '';

  beforeAll(async () => {
    await prisma.$connect();
    workerHandle = startDispatchWorker(1);

    const c = await request(app).post('/api/auth/register').send({
      email: `cust.disp-${runSuffix}@tomato.test`,
      password: 'Password123!',
      name: 'Dispatch Customer',
      role: 'CUSTOMER',
    });
    customerToken = c.body.token;

    const r = await request(app).post('/api/auth/register').send({
      email: `rest.disp-${runSuffix}@tomato.test`,
      password: 'Password123!',
      name: 'Dispatch Kitchen',
      role: 'RESTAURANT',
      lat: 12.9716,
      lng: 77.5946,
    });
    restaurantToken = r.body.token;
    restaurantId = r.body.user.actorId;

    const menu = await request(app)
      .post(`/api/restaurants/${restaurantId}/menu`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ name: 'Biryani', price: 25000 });
    menuItemId = menu.body.id;

    // Rider 1 (closer, capacity 1)
    const r1 = await request(app).post('/api/auth/register').send({
      email: `r1.disp-${runSuffix}@tomato.test`,
      password: 'Password123!',
      name: 'Rider Near',
      role: 'RIDER',
      capacity: 1,
    });
    rider1Token = r1.body.token;
    rider1Id = r1.body.user.actorId;

    // Rider 2 (slightly farther, capacity 1)
    const r2 = await request(app).post('/api/auth/register').send({
      email: `r2.disp-${runSuffix}@tomato.test`,
      password: 'Password123!',
      name: 'Rider Next',
      role: 'RIDER',
      capacity: 1,
    });
    rider2Token = r2.body.token;
    rider2Id = r2.body.user.actorId;

    // Ping Rider 1 at 0.1 km and Rider 2 at ~1.1 km
    await request(app)
      .post(`/api/riders/${rider1Id}/location`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({ lat: 12.972, lng: 77.595 });

    await request(app)
      .post(`/api/riders/${rider2Id}/location`)
      .set('Authorization', `Bearer ${rider2Token}`)
      .send({ lat: 12.9816, lng: 77.5946 });
  });

  afterAll(async () => {
    await workerHandle.stop();
    await closeDispatchQueue();

    const redis = getRedisClient();
    await redis.zrem(RIDERS_GEO_KEY, rider1Id, rider2Id);
    await redis.zrem(RIDERS_LAST_SEEN_ZSET, rider1Id, rider2Id);
    await redis.del(
      riderOnlineKey(rider1Id),
      riderOnlineKey(rider2Id),
      riderMetaKey(rider1Id),
      riderMetaKey(rider2Id),
      `rider:active_orders:${rider1Id}`,
      `rider:active_orders:${rider2Id}`,
    );

    const users = await prisma.user.findMany({
      where: { email: { endsWith: `.disp-${runSuffix}@tomato.test` } },
      include: { customer: true, restaurant: true, rider: true },
    });
    const customerIds = users.map((u) => u.customer?.id).filter((id): id is string => Boolean(id));
    const actorIds = [
      ...customerIds,
      ...users.map((u) => u.restaurant?.id).filter((id): id is string => Boolean(id)),
      ...users.map((u) => u.rider?.id).filter((id): id is string => Boolean(id)),
    ];
    if (customerIds.length > 0) {
      const orders = await prisma.order.findMany({
        where: { customerId: { in: customerIds } },
        select: { id: true },
      });
      const orderIds = orders.map((o) => o.id);
      if (orderIds.length > 0) {
        await prisma.paymentEvent.deleteMany({ where: { orderId: { in: orderIds } } });
        await prisma.outboxEvent.deleteMany({ where: { aggregateId: { in: orderIds } } });
        await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
      }
    }
    if (actorIds.length > 0) {
      await prisma.idempotencyKey.deleteMany({ where: { actorId: { in: actorIds } } });
    }
    await prisma.user.deleteMany({
      where: { email: { endsWith: `.disp-${runSuffix}@tomato.test` } },
    });

    await disconnectRedis();
    await disconnectPrisma();
  });

  async function createPaidAndAcceptedOrder(key: string): Promise<string> {
    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `disp-create-${key}-${runSuffix}`)
      .send({
        restaurantId,
        items: [{ menuItemId, quantity: 1 }],
        deliveryLat: 12.975,
        deliveryLng: 77.596,
        deliveryAddress: 'Koramangala',
      });
    expect(orderRes.status).toBe(201);
    const orderId = orderRes.body.id as string;
    const total = orderRes.body.total as number;

    const now = Math.floor(Date.now() / 1000);
    const rawWebhook = JSON.stringify({
      eventId: `evt-disp-${key}-${runSuffix}`,
      type: 'payment.succeeded',
      orderId,
      amount: total,
    });
    const sig = computeWebhookHmacHex(env.PAYMENT_WEBHOOK_SECRET, now, rawWebhook);
    const payRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${now},v1=${sig}`)
      .send(rawWebhook);
    expect(payRes.status).toBe(200);

    const accRes = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .set('Idempotency-Key', `disp-accept-${key}-${runSuffix}`)
      .send({ status: 'ACCEPTED' });
    expect(accRes.status).toBe(200);

    return orderId;
  }

  it('dispatches nearest rider, reserves capacity on PENDING offer, routes next order to Rider 2, and completes delivery', async () => {
    const order1Id = await createPaidAndAcceptedOrder('o1');

    // Wait for worker to create PENDING offer on Rider 1 (closest)
    let r1Offers: Array<{ offer_id: string; order_id: string }> = [];
    await waitForCondition(async () => {
      const res = await request(app)
        .get(`/api/riders/${rider1Id}/offers`)
        .set('Authorization', `Bearer ${rider1Token}`);
      expect(res.status).toBe(200);
      expect(Object.keys(res.body)).toEqual(['offers']);
      r1Offers = res.body.offers;
      return r1Offers.length === 1;
    });

    expect(Object.keys(r1Offers[0]!).sort()).toEqual(['offer_id', 'order_id']);
    expect(r1Offers[0]!.order_id).toBe(order1Id);

    // Rider 1's capacity=1 is already reserved by PENDING offer!
    const rider1Row = await prisma.rider.findUniqueOrThrow({ where: { id: rider1Id } });
    expect(rider1Row.reservedLoad).toBe(1);

    // Second order must skip Rider 1 (full capacity) and offer to Rider 2!
    const order2Id = await createPaidAndAcceptedOrder('o2');
    let r2Offers: Array<{ offer_id: string; order_id: string }> = [];
    await waitForCondition(async () => {
      const res = await request(app)
        .get(`/api/riders/${rider2Id}/offers`)
        .set('Authorization', `Bearer ${rider2Token}`);
      r2Offers = res.body.offers;
      return r2Offers.length === 1;
    });
    expect(r2Offers[0]!.order_id).toBe(order2Id);

    // Rider 1 accepts offer 1
    const acceptRes = await request(app)
      .post(`/api/riders/${rider1Id}/offers/${r1Offers[0]!.offer_id}/accept`)
      .set('Authorization', `Bearer ${rider1Token}`);
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.status).toBe('ACCEPTED');

    const o1After = await request(app)
      .get(`/api/orders/${order1Id}`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(o1After.body.riderId).toBe(rider1Id);

    // Rider 2 accepts offer 2, and we finish order1 + order2 cleanly to free capacity
    await request(app)
      .post(`/api/riders/${rider2Id}/offers/${r2Offers[0]!.offer_id}/accept`)
      .set('Authorization', `Bearer ${rider2Token}`);

    for (const [oId, rTok] of [
      [order1Id, rider1Token],
      [order2Id, rider2Token],
    ] as const) {
      await request(app)
        .post(`/api/orders/${oId}/status`)
        .set('Authorization', `Bearer ${restaurantToken}`)
        .set('Idempotency-Key', `ready-${oId}`)
        .send({ status: 'READY' });
      await request(app)
        .post(`/api/orders/${oId}/status`)
        .set('Authorization', `Bearer ${rTok}`)
        .set('Idempotency-Key', `pickup-${oId}`)
        .send({ status: 'PICKED_UP' });
      await request(app)
        .post(`/api/orders/${oId}/status`)
        .set('Authorization', `Bearer ${rTok}`)
        .set('Idempotency-Key', `deliver-${oId}`)
        .send({ status: 'DELIVERED' });
    }

    const r1Done = await prisma.rider.findUniqueOrThrow({ where: { id: rider1Id } });
    const r2Done = await prisma.rider.findUniqueOrThrow({ where: { id: rider2Id } });
    expect(r1Done.reservedLoad).toBe(0);
    expect(r2Done.reservedLoad).toBe(0);
  });

  it('rejects late acceptance of expired offers and redispatches to next eligible rider', async () => {
    const prevTimeout = env.OFFER_TIMEOUT_MS;
    env.OFFER_TIMEOUT_MS = 250;

    try {
      const order3Id = await createPaidAndAcceptedOrder('expiry');

      // Wait for initial offer to Rider 1
      let offer1Id = '';
      await waitForCondition(async () => {
        const offer = await prisma.dispatchOffer.findFirst({
          where: { orderId: order3Id, riderId: rider1Id },
        });
        if (offer) {
          offer1Id = offer.id;
          return true;
        }
        return false;
      });

      // Wait for offer1 to expire (250ms) and order3 to redispatch to Rider 2
      let r2Offers: Array<{ offer_id: string; order_id: string }> = [];
      await waitForCondition(async () => {
        const res = await request(app)
          .get(`/api/riders/${rider2Id}/offers`)
          .set('Authorization', `Bearer ${rider2Token}`);
        r2Offers = res.body.offers;
        return r2Offers.some((o) => o.order_id === order3Id);
      }, 6000);

      // Late acceptance by Rider 1 MUST be rejected with 409 OFFER_EXPIRED
      const lateAccept = await request(app)
        .post(`/api/riders/${rider1Id}/offers/${offer1Id}/accept`)
        .set('Authorization', `Bearer ${rider1Token}`);
      expect(lateAccept.status).toBe(409);
      expect(lateAccept.body.error.code).toBe('OFFER_EXPIRED');

      const r1Check = await prisma.rider.findUniqueOrThrow({ where: { id: rider1Id } });
      expect(r1Check.reservedLoad).toBe(0);

      // Rider 2 can accept the redispatched offer cleanly
      const r2Offer = r2Offers.find((o) => o.order_id === order3Id)!;
      const r2Accept = await request(app)
        .post(`/api/riders/${rider2Id}/offers/${r2Offer.offer_id}/accept`)
        .set('Authorization', `Bearer ${rider2Token}`);
      expect(r2Accept.status).toBe(200);
    } finally {
      env.OFFER_TIMEOUT_MS = prevTimeout;
    }
  });
});
