import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/app';
import { env } from '../../src/config/env';
import { prisma, disconnectPrisma } from '../../src/database/prisma';
import { disconnectRedis, getRedisClient } from '../../src/database/redis';
import { dispatchService } from '../../src/modules/dispatch/dispatch.service';
import {
  RIDERS_GEO_KEY,
  RIDERS_LAST_SEEN_ZSET,
  riderMetaKey,
  riderOnlineKey,
} from '../../src/modules/riders/riders.geo';
import { closeDispatchQueue } from '../../src/queues/dispatch.queue';
import { computeWebhookHmacHex } from '../../src/utils/crypto';

const app = createApp();
const runSuffix = Date.now();

describe('Dispatch, capacity, idempotency, and webhook concurrency tests', () => {
  let customerToken = '';
  let customerId = '';
  let restaurantToken = '';
  let restaurantId = '';
  let menuItemId = '';
  const createdRiderIds: string[] = [];

  beforeAll(async () => {
    await prisma.$connect();

    const c = await request(app).post('/api/auth/register').send({
      email: `cust.conc-${runSuffix}@tomato.test`,
      password: 'Password123!',
      name: 'Conc Customer',
      role: 'CUSTOMER',
    });
    customerToken = c.body.token;
    customerId = c.body.user.actorId;

    const r = await request(app).post('/api/auth/register').send({
      email: `rest.conc-${runSuffix}@tomato.test`,
      password: 'Password123!',
      name: 'Conc Kitchen',
      role: 'RESTAURANT',
      lat: 12.9716,
      lng: 77.5946,
    });
    restaurantToken = r.body.token;
    restaurantId = r.body.user.actorId;

    const menu = await request(app)
      .post(`/api/restaurants/${restaurantId}/menu`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ name: 'Thali', price: 18000 });
    menuItemId = menu.body.id;
  });

  afterAll(async () => {
    await closeDispatchQueue();
    const redis = getRedisClient();
    if (createdRiderIds.length > 0) {
      await redis.zrem(RIDERS_GEO_KEY, ...createdRiderIds);
      await redis.zrem(RIDERS_LAST_SEEN_ZSET, ...createdRiderIds);
      await redis.del(
        ...createdRiderIds.flatMap((id) => [
          riderOnlineKey(id),
          riderMetaKey(id),
          `rider:active_orders:${id}`,
        ]),
      );
    }

    const orders = await prisma.order.findMany({
      where: { customerId },
      select: { id: true },
    });
    const orderIds = orders.map((o) => o.id);
    if (orderIds.length > 0) {
      await prisma.paymentEvent.deleteMany({ where: { orderId: { in: orderIds } } });
      await prisma.outboxEvent.deleteMany({ where: { aggregateId: { in: orderIds } } });
      await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
    }
    await prisma.idempotencyKey.deleteMany({
      where: { actorId: { in: [customerId, restaurantId, ...createdRiderIds] } },
    });
    await prisma.user.deleteMany({
      where: { email: { endsWith: `.conc-${runSuffix}@tomato.test` } },
    });

    await disconnectRedis();
    await disconnectPrisma();
  });

  async function registerAndPingRider(tag: string, capacity: number, latOffset = 0) {
    const res = await request(app).post('/api/auth/register').send({
      email: `rider.${tag}.conc-${runSuffix}@tomato.test`,
      password: 'Password123!',
      name: `Conc Rider ${tag}`,
      role: 'RIDER',
      capacity,
    });
    const riderId = res.body.user.actorId as string;
    const token = res.body.token as string;
    createdRiderIds.push(riderId);

    await request(app)
      .post(`/api/riders/${riderId}/location`)
      .set('Authorization', `Bearer ${token}`)
      .send({ lat: 12.9716 + latOffset, lng: 77.5946 });

    return { riderId, token };
  }

  async function createReadyToDispatchOrder(key: string): Promise<{ orderId: string; total: number }> {
    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `conc-create-${key}-${runSuffix}`)
      .send({
        restaurantId,
        items: [{ menuItemId, quantity: 1 }],
        deliveryLat: 12.976,
        deliveryLng: 77.595,
        deliveryAddress: 'Bengaluru',
      });
    expect(orderRes.status).toBe(201);
    const orderId = orderRes.body.id as string;
    const total = orderRes.body.total as number;

    const now = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({
      eventId: `evt-conc-${key}-${runSuffix}`,
      type: 'payment.succeeded',
      orderId,
      amount: total,
    });
    const sig = computeWebhookHmacHex(env.PAYMENT_WEBHOOK_SECRET, now, body);
    await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${now},v1=${sig}`)
      .send(body);

    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .set('Idempotency-Key', `conc-accept-${key}-${runSuffix}`)
      .send({ status: 'ACCEPTED' });

    return { orderId, total };
  }

  it('prevents duplicate orders under 10 concurrent identical Idempotency-Key requests', async () => {
    const idemKey = `race-order-${runSuffix}`;
    const payload = {
      restaurantId,
      items: [{ menuItemId, quantity: 2 }],
      deliveryLat: 12.973,
      deliveryLng: 77.595,
      deliveryAddress: 'Concurrent Street',
    };

    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${customerToken}`)
          .set('Idempotency-Key', idemKey)
          .send(payload),
      ),
    );

    const createdIds = new Set(
      responses.filter((r) => r.status === 201).map((r) => r.body.id as string),
    );
    expect(createdIds.size).toBe(1);
    for (const res of responses) {
      expect([201, 409]).toContain(res.status);
    }
  });

  it('prevents duplicate pending offers when 6 concurrent workers dispatch the same order', async () => {
    await registerAndPingRider('dupA', 2, 0.0001);
    await registerAndPingRider('dupB', 2, 0.0002);
    const { orderId } = await createReadyToDispatchOrder('dup-worker');

    await Promise.all(
      Array.from({ length: 6 }, () => dispatchService.dispatchOrder(orderId, 1)),
    );

    const pendingOffers = await prisma.dispatchOffer.findMany({
      where: { orderId, status: 'PENDING' },
    });
    expect(pendingOffers.length).toBe(1);
  });

  it('strictly enforces rider capacity when 5 orders dispatch concurrently for 1 rider of capacity 2', async () => {
    // Take existing riders offline so only our target capacity-2 rider is online
    const redis = getRedisClient();
    for (const prevId of createdRiderIds) {
      await redis.del(riderOnlineKey(prevId));
    }

    const { riderId } = await registerAndPingRider('cap2', 2, 0);
    const orders = await Promise.all(
      Array.from({ length: 5 }, (_, idx) => createReadyToDispatchOrder(`cap-${idx}`)),
    );

    await Promise.all(orders.map((o) => dispatchService.dispatchOrder(o.orderId, 1)));

    const riderOffers = await prisma.dispatchOffer.findMany({
      where: { riderId, status: 'PENDING' },
    });
    expect(riderOffers.length).toBe(2);

    const riderRow = await prisma.rider.findUniqueOrThrow({ where: { id: riderId } });
    expect(riderRow.reservedLoad).toBe(2);
    expect(riderRow.reservedLoad).toBeLessThanOrEqual(riderRow.capacity);
  });

  it('resolves concurrent double-accept and accept-vs-expiry races without load corruption', async () => {
    const redis = getRedisClient();
    for (const prevId of createdRiderIds) {
      await redis.del(riderOnlineKey(prevId));
    }

    const { riderId, token } = await registerAndPingRider('race-acc', 2, 0);
    const { orderId } = await createReadyToDispatchOrder('race-acc');

    const created = await dispatchService.dispatchOrder(orderId, 1);
    expect(created).not.toBeNull();
    const offerId = created!.offerId;

    // Force expiresAt into the immediate past for half the race: test accept vs expiry concurrently
    await prisma.dispatchOffer.update({
      where: { id: offerId },
      data: { expiresAt: new Date(Date.now() - 50) },
    });

    const [acceptResult, expiryResult] = await Promise.allSettled([
      request(app)
        .post(`/api/riders/${riderId}/offers/${offerId}/accept`)
        .set('Authorization', `Bearer ${token}`),
      dispatchService.handleOfferExpiry(offerId),
    ]);

    expect(expiryResult.status).toBe('fulfilled');
    if (acceptResult.status === 'fulfilled') {
      expect(acceptResult.value.status).toBe(409);
    }

    const offerRow = await prisma.dispatchOffer.findUniqueOrThrow({ where: { id: offerId } });
    expect(offerRow.status).toBe('EXPIRED');

    const riderRow = await prisma.rider.findUniqueOrThrow({ where: { id: riderId } });
    expect(riderRow.reservedLoad).toBe(0);

    // Double-accept race on a fresh non-expired offer: only 1 succeeds
    const { orderId: order2Id } = await createReadyToDispatchOrder('double-accept');
    const created2 = await dispatchService.dispatchOrder(order2Id, 1);
    expect(created2).not.toBeNull();

    const [a1, a2] = await Promise.all([
      request(app)
        .post(`/api/riders/${riderId}/offers/${created2!.offerId}/accept`)
        .set('Authorization', `Bearer ${token}`),
      request(app)
        .post(`/api/riders/${riderId}/offers/${created2!.offerId}/accept`)
        .set('Authorization', `Bearer ${token}`),
    ]);

    const statuses = [a1.status, a2.status].sort();
    expect(statuses).toEqual([200, 409]);

    const riderAfterAccept = await prisma.rider.findUniqueOrThrow({ where: { id: riderId } });
    expect(riderAfterAccept.reservedLoad).toBe(1);
  });

  it('handles 8 concurrent identical payment webhook deliveries idempotently', async () => {
    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `conc-wh-order-${runSuffix}`)
      .send({
        restaurantId,
        items: [{ menuItemId, quantity: 1 }],
        deliveryLat: 12.9716,
        deliveryLng: 77.5946,
        deliveryAddress: 'Webhook Lane',
      });
    const orderId = orderRes.body.id as string;
    const total = orderRes.body.total as number;
    const now = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({
      eventId: `evt-conc-race-${runSuffix}`,
      type: 'payment.succeeded',
      orderId,
      amount: total,
    });
    const sig = computeWebhookHmacHex(env.PAYMENT_WEBHOOK_SECRET, now, body);

    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', `t=${now},v1=${sig}`)
          .send(body),
      ),
    );

    for (const res of results) {
      expect(res.status).toBe(200);
    }

    const eventsCount = await prisma.paymentEvent.count({
      where: { eventId: `evt-conc-race-${runSuffix}` },
    });
    expect(eventsCount).toBe(1);

    const orderRow = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    expect(orderRow.paymentStatus).toBe('PAID');
  });
});
