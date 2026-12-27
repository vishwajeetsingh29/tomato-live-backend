import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/app';
import { prisma, disconnectPrisma } from '../../src/database/prisma';
import { disconnectRedis } from '../../src/database/redis';

const app = createApp();
const runSuffix = Date.now();

describe('Order management & idempotency tests (M2)', () => {
  let customerToken = '';
  let customer2Token = '';
  let restaurantToken = '';
  let restaurantId = '';
  let riderToken = '';
  let riderId = '';
  let menuItemId = '';

  beforeAll(async () => {
    await prisma.$connect();

    const c1 = await request(app).post('/api/auth/register').send({
      email: `c1.orders-${runSuffix}@tomato.test`,
      password: 'Password123!',
      name: 'Customer One',
      role: 'CUSTOMER',
    });
    customerToken = c1.body.token;

    const c2 = await request(app).post('/api/auth/register').send({
      email: `c2.orders-${runSuffix}@tomato.test`,
      password: 'Password123!',
      name: 'Customer Two',
      role: 'CUSTOMER',
    });
    customer2Token = c2.body.token;

    const r1 = await request(app).post('/api/auth/register').send({
      email: `rest.orders-${runSuffix}@tomato.test`,
      password: 'Password123!',
      name: 'Order Kitchen',
      role: 'RESTAURANT',
      lat: 12.9716,
      lng: 77.5946,
    });
    restaurantToken = r1.body.token;
    restaurantId = r1.body.user.actorId;

    const rd1 = await request(app).post('/api/auth/register').send({
      email: `rider.orders-${runSuffix}@tomato.test`,
      password: 'Password123!',
      name: 'Order Rider',
      role: 'RIDER',
      capacity: 2,
    });
    riderToken = rd1.body.token;
    riderId = rd1.body.user.actorId;

    const menuRes = await request(app)
      .post(`/api/restaurants/${restaurantId}/menu`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({
        name: 'Masala Dosa',
        price: 15000,
      });
    expect(menuRes.status).toBe(201);
    menuItemId = menuRes.body.id;
  });

  afterAll(async () => {
    const users = await prisma.user.findMany({
      where: { email: { endsWith: `.orders-${runSuffix}@tomato.test` } },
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
        await prisma.outboxEvent.deleteMany({ where: { aggregateId: { in: orderIds } } });
        await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
      }
    }
    if (actorIds.length > 0) {
      await prisma.idempotencyKey.deleteMany({ where: { actorId: { in: actorIds } } });
    }
    await prisma.user.deleteMany({
      where: { email: { endsWith: `.orders-${runSuffix}@tomato.test` } },
    });

    await disconnectRedis();
    await disconnectPrisma();
  });

  it('requires Idempotency-Key, computes server totals, and replays idempotently', async () => {
    const missingKey = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        restaurantId,
        items: [{ menuItemId, quantity: 2 }],
        deliveryLat: 12.9716,
        deliveryLng: 77.5946,
        deliveryAddress: 'Indiranagar',
      });
    expect(missingKey.status).toBe(400);
    expect(missingKey.body.error.code).toBe('MISSING_IDEMPOTENCY_KEY');

    const payload = {
      restaurantId,
      items: [{ menuItemId, quantity: 2 }],
      deliveryLat: 12.9716,
      deliveryLng: 77.5946,
      deliveryAddress: 'Indiranagar',
      total: 1, // ignored by server
    };

    const first = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `order-create-1-${runSuffix}`)
      .send(payload);

    expect(first.status).toBe(201);
    expect(first.body.id).toBeTypeOf('string');
    expect(first.body.status).toBe('PLACED');
    // subtotal = 30000, deliveryFee = 2500 (0 km), tax = 1500 (5%) => total = 34000
    expect(first.body.subtotal).toBe(30000);
    expect(first.body.deliveryFee).toBe(2500);
    expect(first.body.tax).toBe(1500);
    expect(first.body.total).toBe(34000);

    const replay = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `order-create-1-${runSuffix}`)
      .send(payload);

    expect(replay.status).toBe(201);
    expect(replay.body.id).toBe(first.body.id);
    expect(replay.body.total).toBe(34000);

    const mismatch = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `order-create-1-${runSuffix}`)
      .send({
        ...payload,
        items: [{ menuItemId, quantity: 3 }],
      });
    expect(mismatch.status).toBe(422);
    expect(mismatch.body.error.code).toBe('IDEMPOTENCY_KEY_MISMATCH');

    // Ownership check on GET /api/orders/:id
    const forbidden = await request(app)
      .get(`/api/orders/${first.body.id}`)
      .set('Authorization', `Bearer ${customer2Token}`);
    expect(forbidden.status).toBe(403);
  });

  it('blocks unpaid acceptance and enforces full state machine + outbox creation', async () => {
    const created = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `order-sm-${runSuffix}`)
      .send({
        restaurantId,
        items: [{ menuItemId, quantity: 1 }],
        deliveryLat: 12.9816,
        deliveryLng: 77.5946,
        deliveryAddress: 'Koramangala',
      });
    expect(created.status).toBe(201);
    const orderId = created.body.id as string;

    // Unpaid acceptance blocked
    const unpaidAccept = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .set('Idempotency-Key', `unpaid-accept-${runSuffix}`)
      .send({ status: 'ACCEPTED' });
    expect(unpaidAccept.status).toBe(409);
    expect(unpaidAccept.body.error.code).toBe('PAYMENT_REQUIRED');

    // Mark paid in DB (webhook flow tested in Phase 5)
    await prisma.order.update({
      where: { id: orderId },
      data: { paymentStatus: 'PAID', paidAt: new Date() },
    });

    // Skip transition PLACED -> READY rejected
    const skip = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .set('Idempotency-Key', `skip-ready-${runSuffix}`)
      .send({ status: 'READY' });
    expect(skip.status).toBe(409);
    expect(skip.body.error.code).toBe('INVALID_STATE_TRANSITION');

    // PLACED -> ACCEPTED succeeds & creates OutboxEvent
    const accepted = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .set('Idempotency-Key', `accept-${runSuffix}`)
      .send({ status: 'ACCEPTED' });
    expect(accepted.status).toBe(200);
    expect(accepted.body.status).toBe('ACCEPTED');

    const outbox = await prisma.outboxEvent.findFirst({
      where: { aggregateId: orderId, eventType: 'DISPATCH_ORDER' },
    });
    expect(outbox).not.toBeNull();

    // ACCEPTED -> READY
    const ready = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .set('Idempotency-Key', `ready-${runSuffix}`)
      .send({ status: 'READY' });
    expect(ready.status).toBe(200);
    expect(ready.body.status).toBe('READY');

    // Customer cannot cancel once READY
    const lateCancel = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `late-cancel-${runSuffix}`)
      .send({ status: 'CANCELLED' });
    expect(lateCancel.status).toBe(409);
    expect(lateCancel.body.error.code).toBe('CANCELLATION_NOT_ALLOWED');

    // Assign rider (simulated for Phase 4; dispatch tested in Phase 7)
    await prisma.order.update({
      where: { id: orderId },
      data: { riderId },
    });
    await prisma.rider.update({
      where: { id: riderId },
      data: { reservedLoad: 1 },
    });

    // READY -> PICKED_UP
    const pickedUp = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${riderToken}`)
      .set('Idempotency-Key', `pickup-${runSuffix}`)
      .send({ status: 'PICKED_UP' });
    expect(pickedUp.status).toBe(200);
    expect(pickedUp.body.status).toBe('PICKED_UP');

    // PICKED_UP -> DELIVERED releases rider reservedLoad
    const delivered = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${riderToken}`)
      .set('Idempotency-Key', `deliver-${runSuffix}`)
      .send({ status: 'DELIVERED' });
    expect(delivered.status).toBe(200);
    expect(delivered.body.status).toBe('DELIVERED');

    const riderRow = await prisma.rider.findUniqueOrThrow({ where: { id: riderId } });
    expect(riderRow.reservedLoad).toBe(0);

    // Terminal state rejects cancellation
    const cancelDelivered = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .set('Idempotency-Key', `cancel-delivered-${runSuffix}`)
      .send({ status: 'CANCELLED' });
    expect(cancelDelivered.status).toBe(409);
  });

  it('allows customer cancellation in PLACED/ACCEPTED and marks paid order REFUNDED', async () => {
    const created = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `order-cancel-${runSuffix}`)
      .send({
        restaurantId,
        items: [{ menuItemId, quantity: 1 }],
        deliveryLat: 12.9716,
        deliveryLng: 77.5946,
        deliveryAddress: 'MG Road',
      });
    const orderId = created.body.id as string;

    await prisma.order.update({
      where: { id: orderId },
      data: { paymentStatus: 'PAID', paidAt: new Date() },
    });

    const cancelled = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `cust-cancel-${runSuffix}`)
      .send({ status: 'CANCELLED', reason: 'Ordered by mistake' });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe('CANCELLED');
    expect(cancelled.body.paymentStatus).toBe('REFUNDED');
  });
});
