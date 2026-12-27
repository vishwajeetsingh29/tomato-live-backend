import http from 'node:http';
import type { AddressInfo } from 'node:net';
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
import { sseManager } from '../../src/realtime/sse.manager';
import { computeWebhookHmacHex } from '../../src/utils/crypto';

const app = createApp();
const runSuffix = Date.now();

interface SseEvent {
  event: string;
  data: Record<string, unknown>;
}

function createSseReader(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  return async function nextEvent(timeoutMs = 5000): Promise<SseEvent> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const separatorIdx = buffer.indexOf('\n\n');
      if (separatorIdx !== -1) {
        const block = buffer.slice(0, separatorIdx);
        buffer = buffer.slice(separatorIdx + 2);
        if (block.startsWith(':')) {
          continue; // skip keepalive comments
        }
        let eventName = 'message';
        let dataLine = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          if (line.startsWith('data:')) dataLine = line.slice(5).trim();
        }
        if (dataLine) {
          return { event: eventName, data: JSON.parse(dataLine) as Record<string, unknown> };
        }
      }

      const remaining = Math.max(50, deadline - Date.now());
      const readPromise = reader.read();
      const timeoutPromise = new Promise<{ done: true; value: undefined }>((resolve) =>
        setTimeout(() => resolve({ done: true, value: undefined }), remaining),
      );
      const { done, value } = await Promise.race([readPromise, timeoutPromise]);
      if (done || !value) break;
      buffer += decoder.decode(value, { stream: true });
    }
    throw new Error('Timed out waiting for SSE event');
  };
}

describe('SSE realtime tracking & ETA tests (M5)', () => {
  let server: http.Server;
  let baseUrl = '';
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
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const c1 = await request(app).post('/api/auth/register').send({
      email: `c1.track-${runSuffix}@tomato.test`,
      password: 'Password123!',
      name: 'Track Customer',
      role: 'CUSTOMER',
    });
    customerToken = c1.body.token;
    customerId = c1.body.user.actorId;

    const c2 = await request(app).post('/api/auth/register').send({
      email: `c2.track-${runSuffix}@tomato.test`,
      password: 'Password123!',
      name: 'Other Customer',
      role: 'CUSTOMER',
    });
    otherCustomerToken = c2.body.token;

    const r = await request(app).post('/api/auth/register').send({
      email: `rest.track-${runSuffix}@tomato.test`,
      password: 'Password123!',
      name: 'Track Kitchen',
      role: 'RESTAURANT',
      lat: 12.9716,
      lng: 77.5946,
    });
    restaurantToken = r.body.token;
    restaurantId = r.body.user.actorId;

    const m = await request(app)
      .post(`/api/restaurants/${restaurantId}/menu`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ name: 'Dosa', price: 12000 });
    menuItemId = m.body.id;

    const rd = await request(app).post('/api/auth/register').send({
      email: `rider.track-${runSuffix}@tomato.test`,
      password: 'Password123!',
      name: 'Track Rider',
      role: 'RIDER',
      capacity: 2,
    });
    riderToken = rd.body.token;
    riderId = rd.body.user.actorId;

    await request(app)
      .post(`/api/riders/${riderId}/location`)
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ lat: 12.9718, lng: 77.5948 });
  });

  afterAll(async () => {
    await sseManager.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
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
      where: { email: { endsWith: `.track-${runSuffix}@tomato.test` } },
    });

    await disconnectRedis();
    await disconnectPrisma();
  });

  it('verifies order ownership on /track and streams live rider location & ETA updates with clean disconnect cleanup', async () => {
    // Create, pay, and accept an order (~3.3 km away from restaurant)
    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `track-create-${runSuffix}`)
      .send({
        restaurantId,
        items: [{ menuItemId, quantity: 1 }],
        deliveryLat: 13.0016,
        deliveryLng: 77.5946,
        deliveryAddress: 'Hebbal',
      });
    const orderId = orderRes.body.id as string;
    const total = orderRes.body.total as number;

    const now = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({
      eventId: `evt-track-${runSuffix}`,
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
      .set('Idempotency-Key', `track-accept-${runSuffix}`)
      .send({ status: 'ACCEPTED' });

    // Unauthorized customer blocked before SSE headers
    const forbidden = await request(app)
      .get(`/api/orders/${orderId}/track`)
      .set('Authorization', `Bearer ${otherCustomerToken}`);
    expect(forbidden.status).toBe(403);

    // Connect SSE stream
    const ac = new AbortController();
    const res = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
      headers: { Authorization: `Bearer ${customerToken}` },
      signal: ac.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(sseManager.getActiveClientCount(orderId)).toBe(1);

    const nextEvent = createSseReader(res.body!);

    const initial = await nextEvent();
    expect(initial.event).toBe('tracking_snapshot');
    expect(initial.data.orderId).toBe(orderId);
    expect(initial.data.status).toBe('ACCEPTED');
    expect(Number(initial.data.distanceKm)).toBeGreaterThan(3);
    expect(Number(initial.data.etaSeconds)).toBeGreaterThan(0);

    // Dispatch & accept rider -> pushes RIDER_ASSIGNED tracking_update
    const offer = await dispatchService.dispatchOrder(orderId, 1);
    expect(offer).not.toBeNull();
    await request(app)
      .post(`/api/riders/${riderId}/offers/${offer!.offerId}/accept`)
      .set('Authorization', `Bearer ${riderToken}`);

    const assignedEvent = await nextEvent();
    expect(assignedEvent.event).toBe('tracking_update');
    expect(assignedEvent.data.riderId).toBe(riderId);
    expect((assignedEvent.data.riderLocation as { lat: number }).lat).toBeCloseTo(12.9718, 3);

    // Mark READY -> PICKED_UP -> Rider pings halfway closer to customer
    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .set('Idempotency-Key', `track-ready-${runSuffix}`)
      .send({ status: 'READY' });
    const readyEvent = await nextEvent();
    expect(readyEvent.data.status).toBe('READY');

    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${riderToken}`)
      .set('Idempotency-Key', `track-pickup-${runSuffix}`)
      .send({ status: 'PICKED_UP' });
    const pickupEvent = await nextEvent();
    expect(pickupEvent.data.status).toBe('PICKED_UP');
    const pickupEta = Number(pickupEvent.data.etaSeconds);

    // Rider moves closer (~halfway to 13.0016)
    await request(app)
      .post(`/api/riders/${riderId}/location`)
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ lat: 12.9916, lng: 77.5946 });

    const locEvent = await nextEvent();
    expect(locEvent.event).toBe('tracking_update');
    expect((locEvent.data.riderLocation as { lat: number }).lat).toBeCloseTo(12.9916, 4);
    expect(Number(locEvent.data.etaSeconds)).toBeLessThan(pickupEta);

    // Disconnect client and verify zero SSE connection leaks
    ac.abort();
    await new Promise((r) => setTimeout(r, 100));
    expect(sseManager.getActiveClientCount(orderId)).toBe(0);
  });
});
