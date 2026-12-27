import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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

describe('AI support tool-grounding & fallback tests (M7)', () => {
  let customerToken = '';
  let otherCustomerToken = '';
  let customerId = '';
  let restaurantToken = '';
  let restaurantId = '';
  let menuItemId = '';
  let riderToken = '';
  let riderId = '';

  beforeAll(async () => {
    await prisma.$connect();

    const c1 = await request(app).post('/api/auth/register').send({
      email: `c1.sup-${runSuffix}@tomato.test`,
      password: 'Password123!',
      name: 'Support Customer',
      role: 'CUSTOMER',
    });
    customerToken = c1.body.token;
    customerId = c1.body.user.actorId;

    const c2 = await request(app).post('/api/auth/register').send({
      email: `c2.sup-${runSuffix}@tomato.test`,
      password: 'Password123!',
      name: 'Other Customer',
      role: 'CUSTOMER',
    });
    otherCustomerToken = c2.body.token;

    const r = await request(app).post('/api/auth/register').send({
      email: `rest.sup-${runSuffix}@tomato.test`,
      password: 'Password123!',
      name: 'Support Kitchen',
      role: 'RESTAURANT',
      lat: 12.9716,
      lng: 77.5946,
    });
    restaurantToken = r.body.token;
    restaurantId = r.body.user.actorId;

    const m = await request(app)
      .post(`/api/restaurants/${restaurantId}/menu`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ name: 'Idli', price: 8000 });
    menuItemId = m.body.id;

    const rd = await request(app).post('/api/auth/register').send({
      email: `rider.sup-${runSuffix}@tomato.test`,
      password: 'Password123!',
      name: 'Support Rider',
      role: 'RIDER',
      capacity: 2,
    });
    riderToken = rd.body.token;
    riderId = rd.body.user.actorId;

    await request(app)
      .post(`/api/riders/${riderId}/location`)
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ lat: 12.9735, lng: 77.596 });
  });

  afterAll(async () => {
    await closeDispatchQueue();
    const redis = getRedisClient();
    await redis.zrem(RIDERS_GEO_KEY, riderId);
    await redis.zrem(RIDERS_LAST_SEEN_ZSET, riderId);
    await redis.del(
      riderOnlineKey(riderId),
      riderMetaKey(riderId),
      `rider:active_orders:${riderId}`,
    );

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
      where: { actorId: { in: [customerId, restaurantId, riderId] } },
    });
    await prisma.user.deleteMany({
      where: { email: { endsWith: `.sup-${runSuffix}@tomato.test` } },
    });

    await disconnectRedis();
    await disconnectPrisma();
  });

  it('grounds answers in real order, dispatch, and Redis GEO state, enforces ownership, and handles LLM fallback safely', async () => {
    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `sup-create-${runSuffix}`)
      .send({
        restaurantId,
        items: [{ menuItemId, quantity: 2 }],
        deliveryLat: 12.9916,
        deliveryLng: 77.5946,
        deliveryAddress: 'Yelahanka Road',
      });
    const orderId = orderRes.body.id as string;
    const total = orderRes.body.total as number;

    // Ownership guard
    const forbidden = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${otherCustomerToken}`)
      .send({ orderId, question: 'Where is my order?' });
    expect(forbidden.status).toBe(403);

    // Unpaid order -> PAYMENT_PENDING classification
    const unpaidAsk = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ orderId, question: 'Why is my order late?' });
    expect(unpaidAsk.status).toBe(200);
    expect(unpaidAsk.body.source).toBe('fallback');
    expect(unpaidAsk.body.delayClassification.category).toBe('PAYMENT_PENDING');
    expect(unpaidAsk.body.facts.status).toBe('PLACED');
    expect(unpaidAsk.body.facts.riderLocation).toBeNull();

    // Pay, accept, dispatch, and assign rider
    const now = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({
      eventId: `evt-sup-${runSuffix}`,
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
      .set('Idempotency-Key', `sup-acc-${runSuffix}`)
      .send({ status: 'ACCEPTED' });

    const offer = await dispatchService.dispatchOrder(orderId, 1);
    await request(app)
      .post(`/api/riders/${riderId}/offers/${offer!.offerId}/accept`)
      .set('Authorization', `Bearer ${riderToken}`);

    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .set('Idempotency-Key', `sup-ready-${runSuffix}`)
      .send({ status: 'READY' });

    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${riderToken}`)
      .set('Idempotency-Key', `sup-pickup-${runSuffix}`)
      .send({ status: 'PICKED_UP' });

    // "Where is my order?" & "When will my order arrive?"
    const whereAsk = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ order_id: orderId, question: 'Where is my order?' });
    expect(whereAsk.status).toBe(200);
    expect(whereAsk.body.facts.status).toBe('PICKED_UP');
    expect(whereAsk.body.facts.riderLocation.lat).toBeCloseTo(12.9735, 3);
    expect(whereAsk.body.facts.etaSeconds).toBeGreaterThan(0);
    expect(whereAsk.body.answer).toContain('PICKED_UP');
    expect(whereAsk.body.answer).toContain('12.9735');

    const whenAsk = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ orderId, question: 'When will my order arrive?' });
    expect(whenAsk.status).toBe(200);
    expect(whenAsk.body.answer).toContain(String(whenAsk.body.facts.etaSeconds));

    // Verify external LLM call grounding + automatic fallback when provider errors
    const prevKey = env.LLM_API_KEY;
    env.LLM_API_KEY = 'test-key';
    const originalFetch = globalThis.fetch;
    try {
      const mockFetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: `Order ${orderId} is PICKED_UP and ETA is ${whenAsk.body.facts.etaSeconds}s.`,
              },
            },
          ],
        }),
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const llmRes = await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ orderId, question: 'Where is my order?' });
      expect(llmRes.status).toBe(200);
      expect(llmRes.body.source).toBe('llm');
      expect(mockFetch).toHaveBeenCalledTimes(1);
      const sentBody = JSON.parse(mockFetch.mock.calls[0]![1].body as string);
      expect(sentBody.messages[1].content).toContain(orderId);
      expect(sentBody.messages[1].content).toContain('12.9735');

      // Provider fails -> safe deterministic fallback returned (200)
      globalThis.fetch = vi.fn().mockRejectedValueOnce(new Error('Provider timeout')) as unknown as typeof fetch;
      const fallbackRes = await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ orderId, question: 'Why is my order late?' });
      expect(fallbackRes.status).toBe(200);
      expect(fallbackRes.body.source).toBe('fallback');
      expect(fallbackRes.body.delayClassification.category).toBe('ON_TRACK');
    } finally {
      globalThis.fetch = originalFetch;
      env.LLM_API_KEY = prevKey;
    }
  });
});
