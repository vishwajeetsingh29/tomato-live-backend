import crypto from 'node:crypto';

interface SimConfig {
  baseUrl: string;
  riders: number;
  restaurants: number;
  customers: number;
  orders: number;
  durationMs: number;
  concurrency: number;
  webhookSecret: string;
  lat: number;
  lng: number;
  riderCapacity: number;
  cleanup: boolean;
}

interface ActorSeedResponse {
  batchId: string;
  riders: Array<{
    id: string;
    token: string;
    lat: number;
    lng: number;
  }>;
  restaurants: Array<{
    id: string;
    token: string;
    lat: number;
    lng: number;
    menuItems: Array<{ id: string; price: number }>;
  }>;
  customers: Array<{
    id: string;
    token: string;
  }>;
}

function parseArgs(argv: string[]): SimConfig {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key?.startsWith('--')) {
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        args.set(key.slice(2), next);
        i += 1;
      } else {
        args.set(key.slice(2), 'true');
      }
    }
  }

  return {
    baseUrl: args.get('base-url') ?? process.env.SIM_BASE_URL ?? 'http://127.0.0.1:3000',
    riders: Number(args.get('riders') ?? 100),
    restaurants: Number(args.get('restaurants') ?? 10),
    customers: Number(args.get('customers') ?? 200),
    orders: Number(args.get('orders') ?? 200),
    durationMs: Number(args.get('duration-ms') ?? 0),
    concurrency: Math.min(Math.max(Number(args.get('concurrency') ?? 10), 1), 25),
    webhookSecret:
      args.get('secret') ?? process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
    lat: Number(args.get('lat') ?? 12.9716),
    lng: Number(args.get('lng') ?? 77.5946),
    riderCapacity: Number(args.get('rider-capacity') ?? 2),
    cleanup: args.get('cleanup') === 'true',
  };
}

function signWebhook(secret: string, timestamp: number, rawBody: string): string {
  const v1 = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`, 'utf8')
    .digest('hex');
  return `t=${timestamp},v1=${v1}`;
}

async function runBoundedPool<T>(
  count: number,
  concurrency: number,
  worker: (index: number) => Promise<T>,
): Promise<T[]> {
  const results = new Array<T>(count);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (true) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= count) return;
      results[current] = await worker(current);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, count) }, () => runWorker());
  await Promise.all(workers);
  return results;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[idx]!);
}

async function jsonFetch<T>(
  url: string,
  init: RequestInit,
): Promise<{ status: number; body: T }> {
  const res = await fetch(url, init);
  const text = await res.text();
  let body: unknown = {};
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text };
    }
  }
  return { status: res.status, body: body as T };
}

async function main(): Promise<void> {
  const cfg = parseArgs(process.argv.slice(2));
  const simStartMs = Date.now();
  console.log(
    JSON.stringify({
      event: 'simulator_start',
      config: { ...cfg, webhookSecret: '***' },
    }),
  );

  // 1. Seed actors via evaluation hook
  const seedRes = await jsonFetch<ActorSeedResponse>(`${cfg.baseUrl}/api/eval/actors`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      riders: cfg.riders,
      restaurants: cfg.restaurants,
      customers: cfg.customers,
      near: { lat: cfg.lat, lng: cfg.lng },
      rider_capacity: cfg.riderCapacity,
    }),
  });

  if (seedRes.status !== 201) {
    throw new Error(`Failed to seed actors (${seedRes.status}): ${JSON.stringify(seedRes.body)}`);
  }

  const { riders, restaurants, customers, batchId } = seedRes.body;
  if (riders.length === 0 || restaurants.length === 0 || customers.length === 0) {
    throw new Error('Simulation requires at least 1 rider, 1 restaurant, and 1 customer');
  }

  const riderMap = new Map(riders.map((r) => [r.id, r]));
  const restaurantMap = new Map(restaurants.map((r) => [r.id, r]));

  let stopLoops = false;
  const activeOrders = new Map<
    string,
    {
      orderId: string;
      restaurantId: string;
      acceptedAtMs: number;
    }
  >();

  const dispatchLatencies: number[] = [];
  const createLatencies: number[] = [];
  const webhookLatencies: number[] = [];
  let deliveredCount = 0;
  let failedCount = 0;

  // 2. Bounded rider movement & offer-fulfillment loop
  const riderLoopPromise = (async () => {
    let tick = 0;
    while (!stopLoops) {
      tick += 1;
      await runBoundedPool(riders.length, cfg.concurrency, async (idx) => {
        if (stopLoops) return;
        const rider = riders[idx]!;
        const deltaLat = Math.sin((tick + idx) * 0.5) * 0.0004;
        const deltaLng = Math.cos((tick + idx) * 0.5) * 0.0004;
        rider.lat = Number((rider.lat + deltaLat).toFixed(6));
        rider.lng = Number((rider.lng + deltaLng).toFixed(6));

        await fetch(`${cfg.baseUrl}/api/riders/${rider.id}/location`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${rider.token}`,
          },
          body: JSON.stringify({ lat: rider.lat, lng: rider.lng }),
        }).catch(() => undefined);

        const offersRes = await jsonFetch<{
          offers?: Array<{ offer_id: string; order_id: string }>;
        }>(`${cfg.baseUrl}/api/riders/${rider.id}/offers`, {
          headers: { Authorization: `Bearer ${rider.token}` },
        }).catch(() => ({ status: 500, body: { offers: [] } }));

        const offers = offersRes.body.offers ?? [];
        for (const offer of offers) {
          const acceptRes = await jsonFetch(`${cfg.baseUrl}/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${rider.token}` },
          });
          if (acceptRes.status === 200) {
            const tracked = activeOrders.get(offer.order_id);
            if (tracked) {
              dispatchLatencies.push(Date.now() - tracked.acceptedAtMs);
              const rest = restaurantMap.get(tracked.restaurantId)!;
              await jsonFetch(`${cfg.baseUrl}/api/orders/${offer.order_id}/status`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${rest.token}`,
                  'Idempotency-Key': `sim-ready-${batchId}-${offer.order_id}`,
                },
                body: JSON.stringify({ status: 'READY' }),
              });
              await jsonFetch(`${cfg.baseUrl}/api/orders/${offer.order_id}/status`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${rider.token}`,
                  'Idempotency-Key': `sim-pick-${batchId}-${offer.order_id}`,
                },
                body: JSON.stringify({ status: 'PICKED_UP' }),
              });
              const delivRes = await jsonFetch(`${cfg.baseUrl}/api/orders/${offer.order_id}/status`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${rider.token}`,
                  'Idempotency-Key': `sim-deliv-${batchId}-${offer.order_id}`,
                },
                body: JSON.stringify({ status: 'DELIVERED' }),
              });
              if (delivRes.status === 200) {
                deliveredCount += 1;
                activeOrders.delete(offer.order_id);
              }
            }
          }
        }
      });

      await new Promise((r) => setTimeout(r, 350));
    }
  })();

  // 3. Stream orders with bounded concurrency and optional pacing across durationMs
  const pacingMs = cfg.durationMs > 0 ? Math.floor(cfg.durationMs / cfg.orders) : 0;

  await runBoundedPool(cfg.orders, cfg.concurrency, async (orderIdx) => {
    if (pacingMs > 0) {
      const targetOffsetMs = Math.floor((orderIdx * cfg.durationMs) / cfg.orders);
      const waitMs = simStartMs + targetOffsetMs - Date.now();
      if (waitMs > 0) {
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }

    const customer = customers[orderIdx % customers.length]!;
    const restaurant = restaurants[orderIdx % restaurants.length]!;
    const menuItem = restaurant.menuItems[0]!;

    const t0 = Date.now();
    const orderRes = await jsonFetch<{ id?: string; total?: number }>(
      `${cfg.baseUrl}/api/orders`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${customer.token}`,
          'Idempotency-Key': `sim-create-${batchId}-${orderIdx}`,
        },
        body: JSON.stringify({
          restaurantId: restaurant.id,
          items: [{ menuItemId: menuItem.id, quantity: 1 }],
          deliveryLat: cfg.lat + 0.008,
          deliveryLng: cfg.lng + 0.008,
          deliveryAddress: `Sim Customer Addr ${orderIdx}`,
        }),
      },
    );
    createLatencies.push(Date.now() - t0);

    if (orderRes.status !== 201 || !orderRes.body.id || orderRes.body.total === undefined) {
      failedCount += 1;
      return;
    }

    const orderId = orderRes.body.id;
    const total = orderRes.body.total;
    const nowSec = Math.floor(Date.now() / 1000);
    const webhookBody = JSON.stringify({
      eventId: `sim-evt-${batchId}-${orderIdx}`,
      type: 'payment.succeeded',
      orderId,
      amount: total,
    });
    const sig = signWebhook(cfg.webhookSecret, nowSec, webhookBody);

    const w0 = Date.now();
    const payRes = await jsonFetch(`${cfg.baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': sig,
      },
      body: webhookBody,
    });
    webhookLatencies.push(Date.now() - w0);
    if (payRes.status !== 200) {
      failedCount += 1;
      return;
    }

    const accRes = await jsonFetch(`${cfg.baseUrl}/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${restaurant.token}`,
        'Idempotency-Key': `sim-acc-${batchId}-${orderIdx}`,
      },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });
    if (accRes.status !== 200) {
      failedCount += 1;
      return;
    }

    activeOrders.set(orderId, {
      orderId,
      restaurantId: restaurant.id,
      acceptedAtMs: Date.now(),
    });
  });

  // Wait up to 30s for active dispatched orders to complete delivery
  const drainDeadline = Date.now() + 30000;
  while (activeOrders.size > 0 && Date.now() < drainDeadline) {
    await new Promise((r) => setTimeout(r, 250));
  }
  stopLoops = true;
  await riderLoopPromise;

  createLatencies.sort((a, b) => a - b);
  webhookLatencies.sort((a, b) => a - b);
  dispatchLatencies.sort((a, b) => a - b);
  const mem = process.memoryUsage();

  console.log(
    JSON.stringify(
      {
        event: 'simulator_complete',
        batchId,
        elapsedMs: Date.now() - simStartMs,
        ridersSeeded: riderMap.size,
        ordersRequested: cfg.orders,
        ordersDelivered: deliveredCount,
        ordersPending: activeOrders.size,
        ordersFailed: failedCount,
        latencyMs: {
          orderCreate: {
            p50: percentile(createLatencies, 50),
            p95: percentile(createLatencies, 95),
            max: percentile(createLatencies, 100),
          },
          webhook: {
            p50: percentile(webhookLatencies, 50),
            p95: percentile(webhookLatencies, 95),
            max: percentile(webhookLatencies, 100),
          },
          dispatchAccept: {
            p50: percentile(dispatchLatencies, 50),
            p95: percentile(dispatchLatencies, 95),
            max: percentile(dispatchLatencies, 100),
          },
        },
        simulatorMemoryMb: {
          rss: Math.round(mem.rss / 1024 / 1024),
          heapUsed: Math.round(mem.heapUsed / 1024 / 1024),
        },
      },
      null,
      2,
    ),
  );

  if (cfg.cleanup) {
    const cleanRes = await jsonFetch(`${cfg.baseUrl}/api/eval/actors/${batchId}`, {
      method: 'DELETE',
    });
    console.log(JSON.stringify({ event: 'simulator_cleanup', batchId, result: cleanRes.body }));
  }
}

main().catch((err) => {
  console.error('Simulator fatal error:', err);
  process.exit(1);
});
