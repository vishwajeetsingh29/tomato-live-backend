import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/app';
import { env } from '../../src/config/env';
import { prisma, disconnectPrisma } from '../../src/database/prisma';
import { disconnectRedis } from '../../src/database/redis';
import { computeWebhookHmacHex } from '../../src/utils/crypto';

const app = createApp();
const runSuffix = Date.now();

function signPayload(rawJson: string, timestamp: number): string {
  const sig = computeWebhookHmacHex(env.PAYMENT_WEBHOOK_SECRET, timestamp, rawJson);
  return `t=${timestamp},v1=${sig}`;
}

describe('Payment webhook integration tests (M6)', () => {
  let customerToken = '';
  let restaurantToken = '';
  let restaurantId = '';
  let menuItemId = '';

  beforeAll(async () => {
    await prisma.$connect();

    const c = await request(app).post('/api/auth/register').send({
      email: `cust.pay-${runSuffix}@tomato.test`,
      password: 'Password123!',
      name: 'Pay Customer',
      role: 'CUSTOMER',
    });
    customerToken = c.body.token;

    const r = await request(app).post('/api/auth/register').send({
      email: `rest.pay-${runSuffix}@tomato.test`,
      password: 'Password123!',
      name: 'Pay Kitchen',
      role: 'RESTAURANT',
      lat: 12.9716,
      lng: 77.5946,
    });
    restaurantToken = r.body.token;
    restaurantId = r.body.user.actorId;

    const m = await request(app)
      .post(`/api/restaurants/${restaurantId}/menu`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ name: 'Paneer Roll', price: 20000 });
    menuItemId = m.body.id;
  });

  afterAll(async () => {
    const users = await prisma.user.findMany({
      where: { email: { endsWith: `.pay-${runSuffix}@tomato.test` } },
      include: { customer: true, restaurant: true },
    });
    const customerIds = users.map((u) => u.customer?.id).filter((id): id is string => Boolean(id));
    const actorIds = [
      ...customerIds,
      ...users.map((u) => u.restaurant?.id).filter((id): id is string => Boolean(id)),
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
      where: { email: { endsWith: `.pay-${runSuffix}@tomato.test` } },
    });
    await disconnectRedis();
    await disconnectPrisma();
  });

  async function createFreshOrder(keySuffix: string): Promise<{ orderId: string; total: number }> {
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `pay-order-${keySuffix}-${runSuffix}`)
      .send({
        restaurantId,
        items: [{ menuItemId, quantity: 1 }],
        deliveryLat: 12.9716,
        deliveryLng: 77.5946,
        deliveryAddress: 'MG Road',
      });
    expect(res.status).toBe(201);
    return { orderId: res.body.id, total: res.body.total };
  }

  it('rejects invalid signatures and stale timestamps', async () => {
    const { orderId, total } = await createFreshOrder('invalid-sig');
    const rawBody = JSON.stringify({
      eventId: `evt-bad-${runSuffix}`,
      type: 'payment.succeeded',
      orderId,
      amount: total,
    });

    const badSig = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`)
      .send(rawBody);
    expect(badSig.status).toBe(401);
    expect(badSig.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

    const staleTs = Math.floor(Date.now() / 1000) - 600;
    const expired = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signPayload(rawBody, staleTs))
      .send(rawBody);
    expect(expired.status).toBe(401);
    expect(expired.body.error.code).toBe('WEBHOOK_TIMESTAMP_EXPIRED');
  });

  it('rejects payment amount mismatches and keeps order unpaid', async () => {
    const { orderId, total } = await createFreshOrder('mismatch');
    const now = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      eventId: `evt-mismatch-${runSuffix}`,
      type: 'payment.succeeded',
      orderId,
      amount: total - 100,
    });

    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signPayload(rawBody, now))
      .send(rawBody);

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('PAYMENT_AMOUNT_MISMATCH');

    const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    expect(order.paymentStatus).toBe('PENDING');

    const acceptBlocked = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .set('Idempotency-Key', `accept-mismatch-${runSuffix}`)
      .send({ status: 'ACCEPTED' });
    expect(acceptBlocked.status).toBe(409);
  });

  it('verifies non-canonical raw body, marks order PAID, prevents replay, and unlocks acceptance', async () => {
    const { orderId, total } = await createFreshOrder('valid');
    const now = Math.floor(Date.now() / 1000);
    // Deliberate irregular whitespace & snake_case keys to verify raw body preservation
    const rawBody = `{  "event_id" : "evt-valid-${runSuffix}" ,\n  "event_type": "payment.succeeded", "order_id": "${orderId}", "amount": ${total}  }`;
    const sig = signPayload(rawBody, now);

    const first = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', sig)
      .send(rawBody);
    expect(first.status).toBe(200);
    expect(first.body.received).toBe(true);
    expect(first.body.paymentStatus).toBe('PAID');

    // Replay same event_id -> idempotent duplicate response, zero extra mutations
    const replay = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', sig)
      .send(rawBody);
    expect(replay.status).toBe(200);
    expect(replay.body.duplicate).toBe(true);

    // Different event_id for already-paid order -> safely ignored
    const secondEventRaw = JSON.stringify({
      eventId: `evt-second-${runSuffix}`,
      type: 'payment.succeeded',
      orderId,
      amount: total,
    });
    const second = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signPayload(secondEventRaw, now))
      .send(secondEventRaw);
    expect(second.status).toBe(200);
    expect(second.body.alreadyPaid).toBe(true);

    // Now restaurant acceptance succeeds
    const accepted = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .set('Idempotency-Key', `accept-paid-${runSuffix}`)
      .send({ status: 'ACCEPTED' });
    expect(accepted.status).toBe(200);
    expect(accepted.body.status).toBe('ACCEPTED');
  });
});
