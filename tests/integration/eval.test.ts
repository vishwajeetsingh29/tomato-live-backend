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

describe('Evaluation hooks & full end-to-end flow tests', () => {
  let workerHandle: RunningDispatchWorker;
  const seededBatches: Array<{
    batchId: string;
    riderIds: string[];
    customerIds: string[];
    actorIds: string[];
  }> = [];

  beforeAll(async () => {
    await prisma.$connect();
    workerHandle = startDispatchWorker(1);
  });

  afterAll(async () => {
    await workerHandle.stop();
    await closeDispatchQueue();

    const redis = getRedisClient();
    for (const batch of seededBatches) {
      if (batch.riderIds.length > 0) {
        await redis.zrem(RIDERS_GEO_KEY, ...batch.riderIds);
        await redis.zrem(RIDERS_LAST_SEEN_ZSET, ...batch.riderIds);
        await redis.del(
          ...batch.riderIds.flatMap((id) => [
            riderOnlineKey(id),
            riderMetaKey(id),
            `rider:active_orders:${id}`,
          ]),
        );
      }
      if (batch.customerIds.length > 0) {
        const orders = await prisma.order.findMany({
          where: { customerId: { in: batch.customerIds } },
          select: { id: true },
        });
        const orderIds = orders.map((o) => o.id);
        if (orderIds.length > 0) {
          await prisma.paymentEvent.deleteMany({ where: { orderId: { in: orderIds } } });
          await prisma.outboxEvent.deleteMany({ where: { aggregateId: { in: orderIds } } });
          await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
        }
      }
      if (batch.actorIds.length > 0) {
        await prisma.idempotencyKey.deleteMany({ where: { actorId: { in: batch.actorIds } } });
      }
      await prisma.user.deleteMany({
        where: { email: { contains: `.${batch.batchId}.` } },
      });
    }

    await disconnectRedis();
    await disconnectPrisma();
  });

  it('respects ENABLE_EVAL_HOOKS flag when disabled', async () => {
    const prevFlag = env.ENABLE_EVAL_HOOKS;
    env.ENABLE_EVAL_HOOKS = false;
    try {
      const res = await request(app).post('/api/eval/actors').send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('EVAL_HOOKS_DISABLED');
    } finally {
      env.ENABLE_EVAL_HOOKS = prevFlag;
    }
  });

  it('seeds 100 riders, 10 restaurants, and 200 customers via POST /api/eval/actors and completes full E2E delivery', async () => {
    const seedRes = await request(app).post('/api/eval/actors').send({
      riders: 100,
      restaurants: 10,
      customers: 200,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    });

    expect(seedRes.status).toBe(201);
    expect(seedRes.body.riders).toHaveLength(100);
    expect(seedRes.body.restaurants).toHaveLength(10);
    expect(seedRes.body.customers).toHaveLength(200);
    expect(seedRes.body.summary.rider_capacity).toBe(2);

    const riders = seedRes.body.riders as Array<{ id: string; token: string }>;
    const restaurants = seedRes.body.restaurants as Array<{
      id: string;
      token: string;
      menuItems: Array<{ id: string; price: number }>;
    }>;
    const customers = seedRes.body.customers as Array<{ id: string; token: string }>;

    seededBatches.push({
      batchId: seedRes.body.batchId,
      riderIds: riders.map((r) => r.id),
      customerIds: customers.map((c) => c.id),
      actorIds: [
        ...riders.map((r) => r.id),
        ...restaurants.map((r) => r.id),
        ...customers.map((c) => c.id),
      ],
    });

    const customer = customers[0]!;
    const restaurant = restaurants[0]!;
    const menuItem = restaurant.menuItems[0]!;

    // 1. Place order
    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', `eval-e2e-${seedRes.body.batchId}`)
      .send({
        restaurantId: restaurant.id,
        items: [{ menuItemId: menuItem.id, quantity: 2 }],
        deliveryLat: 12.98,
        deliveryLng: 77.6,
        deliveryAddress: 'Eval Delivery Street',
      });
    expect(orderRes.status).toBe(201);
    const orderId = orderRes.body.id as string;
    const total = orderRes.body.total as number;

    // 2. Payment webhook
    const now = Math.floor(Date.now() / 1000);
    const rawWebhook = JSON.stringify({
      eventId: `evt-eval-${seedRes.body.batchId}`,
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

    // 3. Restaurant accepts
    const accRes = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .set('Idempotency-Key', `eval-acc-${seedRes.body.batchId}`)
      .send({ status: 'ACCEPTED' });
    expect(accRes.status).toBe(200);

    // 4. Locate which of the 100 seeded riders received the async BullMQ offer
    let winningRider: { id: string; token: string } | null = null;
    let winningOfferId = '';

    await waitForCondition(async () => {
      const offer = await prisma.dispatchOffer.findFirst({
        where: { orderId, status: 'PENDING' },
      });
      if (!offer) return false;
      winningRider = riders.find((r) => r.id === offer.riderId) ?? null;
      winningOfferId = offer.id;
      return Boolean(winningRider);
    });

    const riderOffersRes = await request(app)
      .get(`/api/riders/${winningRider!.id}/offers`)
      .set('Authorization', `Bearer ${winningRider!.token}`);
    expect(riderOffersRes.status).toBe(200);
    expect(riderOffersRes.body.offers).toEqual([
      { offer_id: winningOfferId, order_id: orderId },
    ]);

    // 5. Rider accepts -> Ready -> Picked Up -> AI support -> Delivered
    const acceptOfferRes = await request(app)
      .post(`/api/riders/${winningRider!.id}/offers/${winningOfferId}/accept`)
      .set('Authorization', `Bearer ${winningRider!.token}`);
    expect(acceptOfferRes.status).toBe(200);

    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .set('Idempotency-Key', `eval-ready-${seedRes.body.batchId}`)
      .send({ status: 'READY' });

    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${winningRider!.token}`)
      .set('Idempotency-Key', `eval-pick-${seedRes.body.batchId}`)
      .send({ status: 'PICKED_UP' });

    const supportRes = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customer.token}`)
      .send({ orderId, question: 'Where is my order?' });
    expect(supportRes.status).toBe(200);
    expect(supportRes.body.facts.status).toBe('PICKED_UP');
    expect(supportRes.body.facts.riderId).toBe(winningRider!.id);

    const deliverRes = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${winningRider!.token}`)
      .set('Idempotency-Key', `eval-deliv-${seedRes.body.batchId}`)
      .send({ status: 'DELIVERED' });
    expect(deliverRes.status).toBe(200);
    expect(deliverRes.body.status).toBe('DELIVERED');
  });
});
