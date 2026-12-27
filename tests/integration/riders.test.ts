import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/app';
import { prisma, disconnectPrisma } from '../../src/database/prisma';
import { disconnectRedis, getRedisClient } from '../../src/database/redis';
import {
  RIDERS_GEO_KEY,
  RIDERS_LAST_SEEN_ZSET,
  findNearestOnlineRiders,
  riderMetaKey,
  riderOnlineKey,
} from '../../src/modules/riders/riders.geo';
import { ridersRepository } from '../../src/modules/riders/riders.repository';
import { ridersService } from '../../src/modules/riders/riders.service';

const app = createApp();
const runSuffix = Date.now();

describe('Rider location ingestion & Redis GEO tests (M3)', () => {
  let rider1Token = '';
  let rider1Id = '';
  let rider2Token = '';
  let rider2Id = '';
  let customerToken = '';

  beforeAll(async () => {
    await prisma.$connect();

    const r1 = await request(app).post('/api/auth/register').send({
      email: `r1.geo-${runSuffix}@tomato.test`,
      password: 'Password123!',
      name: 'Rider One',
      role: 'RIDER',
      capacity: 2,
    });
    rider1Token = r1.body.token;
    rider1Id = r1.body.user.actorId;

    const r2 = await request(app).post('/api/auth/register').send({
      email: `r2.geo-${runSuffix}@tomato.test`,
      password: 'Password123!',
      name: 'Rider Two',
      role: 'RIDER',
      capacity: 2,
    });
    rider2Token = r2.body.token;
    rider2Id = r2.body.user.actorId;

    const c = await request(app).post('/api/auth/register').send({
      email: `cust.geo-${runSuffix}@tomato.test`,
      password: 'Password123!',
      name: 'Geo Customer',
      role: 'CUSTOMER',
    });
    customerToken = c.body.token;
  });

  afterAll(async () => {
    const redis = getRedisClient();
    await redis.zrem(RIDERS_GEO_KEY, rider1Id, rider2Id);
    await redis.zrem(RIDERS_LAST_SEEN_ZSET, rider1Id, rider2Id);
    await redis.del(
      riderOnlineKey(rider1Id),
      riderOnlineKey(rider2Id),
      riderMetaKey(rider1Id),
      riderMetaKey(rider2Id),
    );
    await prisma.user.deleteMany({
      where: { email: { endsWith: `.geo-${runSuffix}@tomato.test` } },
    });
    await disconnectRedis();
    await disconnectPrisma();
  });

  it('enforces rider auth and ownership on location updates', async () => {
    const unauth = await request(app)
      .post(`/api/riders/${rider1Id}/location`)
      .send({ lat: 12.9716, lng: 77.5946 });
    expect(unauth.status).toBe(401);

    const wrongRole = await request(app)
      .post(`/api/riders/${rider1Id}/location`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ lat: 12.9716, lng: 77.5946 });
    expect(wrongRole.status).toBe(403);

    const wrongOwner = await request(app)
      .post(`/api/riders/${rider1Id}/location`)
      .set('Authorization', `Bearer ${rider2Token}`)
      .send({ lat: 12.9716, lng: 77.5946 });
    expect(wrongOwner.status).toBe(403);
  });

  it('stores pings in Redis GEO, skips DB writes on steady 5s pings, and searches nearest', async () => {
    const markSpy = vi.spyOn(ridersRepository, 'markRiderOnline');

    // First ping transitions offline -> online (1 DB write)
    const ping1 = await request(app)
      .post(`/api/riders/${rider1Id}/location`)
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({ lat: 12.9716, lng: 77.5946 });
    expect(ping1.status).toBe(200);
    expect(ping1.body.online).toBe(true);
    expect(markSpy).toHaveBeenCalledTimes(1);

    // Steady-state 5-second pings hit Redis only (0 DB writes)
    for (let i = 0; i < 3; i += 1) {
      const pingNext = await request(app)
        .post(`/api/riders/${rider1Id}/location`)
        .set('Authorization', `Bearer ${rider1Token}`)
        .send({ lat: 12.9718 + i * 0.0001, lng: 77.5948 });
      expect(pingNext.status).toBe(200);
    }
    expect(markSpy).toHaveBeenCalledTimes(1);
    markSpy.mockRestore();

    // Rider 2 farther away (~2.2 km north)
    await request(app)
      .post(`/api/riders/${rider2Id}/location`)
      .set('Authorization', `Bearer ${rider2Token}`)
      .send({ lat: 12.9916, lng: 77.5946 });

    const nearest = await findNearestOnlineRiders({
      lat: 12.9716,
      lng: 77.5946,
      radiusKm: 5,
      count: 10,
    });
    expect(nearest.map((n) => n.riderId)).toEqual([rider1Id, rider2Id]);
  });

  it('detects offline riders after 60 seconds and excludes them from GEO search', async () => {
    const redis = getRedisClient();
    // Simulate Rider 2's 60s TTL expiring & last_seen falling 65s behind
    await redis.del(riderOnlineKey(rider2Id));
    await redis.zadd(RIDERS_LAST_SEEN_ZSET, Date.now() - 65_000, rider2Id);

    const beforeSweepNearest = await findNearestOnlineRiders({
      lat: 12.9716,
      lng: 77.5946,
      radiusKm: 5,
      count: 10,
    });
    expect(beforeSweepNearest.some((n) => n.riderId === rider2Id)).toBe(false);

    const sweptCount = await ridersService.sweepOfflineRiders(Date.now());
    expect(sweptCount).toBeGreaterThanOrEqual(1);

    const rider2Db = await prisma.rider.findUniqueOrThrow({ where: { id: rider2Id } });
    expect(rider2Db.isOnline).toBe(false);
  });
});
