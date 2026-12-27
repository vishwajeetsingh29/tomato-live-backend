import crypto from 'node:crypto';
import bcrypt from 'bcrypt';
import { Role } from '@prisma/client';
import { env } from '../../config/env';
import { getRedisClient } from '../../database/redis';
import { NotFoundError } from '../../utils/errors';
import { signUserToken } from '../auth/auth.service';
import {
  RIDERS_GEO_KEY,
  RIDERS_LAST_SEEN_ZSET,
  riderMetaKey,
  riderOnlineKey,
} from '../riders/riders.geo';
import {
  adminRepository,
  type SeedCustomerRow,
  type SeedMenuItemRow,
  type SeedRestaurantRow,
  type SeedRiderRow,
  type SeedUserRow,
} from './admin.repository';
import type { EvalActorsInput } from './admin.validator';

function jitterCoordinate(base: number, index: number, spreadDeg = 0.015): number {
  const angle = ((index * 137.508) % 360) * (Math.PI / 180);
  const ratio = ((index % 17) + 1) / 17;
  return Number((base + Math.sin(angle) * spreadDeg * ratio).toFixed(6));
}

function jitterLng(base: number, index: number, spreadDeg = 0.015): number {
  const angle = ((index * 137.508) % 360) * (Math.PI / 180);
  const ratio = ((index % 17) + 1) / 17;
  return Number((base + Math.cos(angle) * spreadDeg * ratio).toFixed(6));
}

export class AdminService {
  async getMetrics() {
    return adminRepository.getOperationalMetrics();
  }

  async seedEvalActors(input: EvalActorsInput) {
    if (!env.ENABLE_EVAL_HOOKS) {
      throw new NotFoundError('Evaluation hooks are disabled', 'EVAL_HOOKS_DISABLED');
    }

    const batchId = crypto.randomUUID().slice(0, 8);
    const now = new Date();
    const nowMs = now.getTime();
    const passwordHash = await bcrypt.hash('EvalPass123!', env.BCRYPT_ROUNDS);

    const users: SeedUserRow[] = [];
    const customers: SeedCustomerRow[] = [];
    const restaurants: SeedRestaurantRow[] = [];
    const menuItems: SeedMenuItemRow[] = [];
    const riders: SeedRiderRow[] = [];

    const customerOutputs: Array<{
      id: string;
      userId: string;
      email: string;
      token: string;
    }> = [];
    const restaurantOutputs: Array<{
      id: string;
      userId: string;
      email: string;
      name: string;
      lat: number;
      lng: number;
      token: string;
      menuItems: Array<{ id: string; name: string; price: number }>;
    }> = [];
    const riderOutputs: Array<{
      id: string;
      userId: string;
      email: string;
      capacity: number;
      lat: number;
      lng: number;
      token: string;
    }> = [];

    for (let i = 0; i < input.customers; i += 1) {
      const userId = crypto.randomUUID();
      const customerId = crypto.randomUUID();
      const email = `eval.cust.${batchId}.${i}@tomato.eval`;

      users.push({
        id: userId,
        email,
        passwordHash,
        name: `Eval Customer ${i}`,
        role: Role.CUSTOMER,
      });
      customers.push({ id: customerId, userId });

      customerOutputs.push({
        id: customerId,
        userId,
        email,
        token: signUserToken({
          userId,
          email,
          role: Role.CUSTOMER,
          actorId: customerId,
        }),
      });
    }

    for (let i = 0; i < input.restaurants; i += 1) {
      const userId = crypto.randomUUID();
      const restaurantId = crypto.randomUUID();
      const email = `eval.rest.${batchId}.${i}@tomato.eval`;
      const name = `Eval Kitchen ${batchId}-${i}`;
      const lat = jitterCoordinate(input.near.lat, i, 0.012);
      const lng = jitterLng(input.near.lng, i, 0.012);

      users.push({
        id: userId,
        email,
        passwordHash,
        name,
        role: Role.RESTAURANT,
      });
      restaurants.push({
        id: restaurantId,
        userId,
        name,
        address: `Eval Street ${i}`,
        lat,
        lng,
      });

      const item1Id = crypto.randomUUID();
      const item2Id = crypto.randomUUID();
      menuItems.push(
        { id: item1Id, restaurantId, name: 'Special Meal', price: 20000 },
        { id: item2Id, restaurantId, name: 'Masala Chai', price: 5000 },
      );

      restaurantOutputs.push({
        id: restaurantId,
        userId,
        email,
        name,
        lat,
        lng,
        token: signUserToken({
          userId,
          email,
          role: Role.RESTAURANT,
          actorId: restaurantId,
        }),
        menuItems: [
          { id: item1Id, name: 'Special Meal', price: 20000 },
          { id: item2Id, name: 'Masala Chai', price: 5000 },
        ],
      });
    }

    for (let i = 0; i < input.riders; i += 1) {
      const userId = crypto.randomUUID();
      const riderId = crypto.randomUUID();
      const email = `eval.rider.${batchId}.${i}@tomato.eval`;
      const lat = jitterCoordinate(input.near.lat, i + 7, 0.015);
      const lng = jitterLng(input.near.lng, i + 7, 0.015);

      users.push({
        id: userId,
        email,
        passwordHash,
        name: `Eval Rider ${i}`,
        role: Role.RIDER,
      });
      riders.push({
        id: riderId,
        userId,
        capacity: input.rider_capacity,
        isOnline: true,
        lastSeenAt: now,
      });

      riderOutputs.push({
        id: riderId,
        userId,
        email,
        capacity: input.rider_capacity,
        lat,
        lng,
        token: signUserToken({
          userId,
          email,
          role: Role.RIDER,
          actorId: riderId,
        }),
      });
    }

    await adminRepository.bulkCreateEvalActors({
      users,
      customers,
      restaurants,
      menuItems,
      riders,
    });

    if (riderOutputs.length > 0) {
      const redis = getRedisClient();
      const pipeline = redis.pipeline();
      const ttl = env.RIDER_OFFLINE_SECONDS;

      for (const rider of riderOutputs) {
        pipeline.geoadd(RIDERS_GEO_KEY, rider.lng, rider.lat, rider.id);
        pipeline.set(riderOnlineKey(rider.id), '1', 'EX', ttl);
        pipeline.hset(riderMetaKey(rider.id), {
          lat: String(rider.lat),
          lng: String(rider.lng),
          lastSeenMs: String(nowMs),
        });
        pipeline.expire(riderMetaKey(rider.id), Math.max(ttl * 10, 3600));
        pipeline.zadd(RIDERS_LAST_SEEN_ZSET, nowMs, rider.id);
      }

      await pipeline.exec();
    }

    return {
      batchId,
      riders: riderOutputs,
      restaurants: restaurantOutputs,
      customers: customerOutputs,
      summary: {
        riders: riderOutputs.length,
        restaurants: restaurantOutputs.length,
        customers: customerOutputs.length,
        rider_capacity: input.rider_capacity,
      },
    };
  }

  async cleanupEvalBatch(batchId: string) {
    if (!env.ENABLE_EVAL_HOOKS) {
      throw new NotFoundError('Evaluation hooks are disabled', 'EVAL_HOOKS_DISABLED');
    }
    const users = await import('../../database/prisma').then(({ prisma }) =>
      prisma.user.findMany({
        where: { email: { contains: `.${batchId}.` } },
        select: { rider: { select: { id: true } } },
      }),
    );
    const riderIds = users.map((u) => u.rider?.id).filter((id): id is string => Boolean(id));
    if (riderIds.length > 0) {
      const redis = getRedisClient();
      await redis.zrem(RIDERS_GEO_KEY, ...riderIds);
      await redis.zrem(RIDERS_LAST_SEEN_ZSET, ...riderIds);
      await redis.del(
        ...riderIds.flatMap((id) => [
          riderOnlineKey(id),
          riderMetaKey(id),
          `rider:active_orders:${id}`,
        ]),
      );
    }
    return adminRepository.deleteEvalBatch(batchId);
  }
}

export const adminService = new AdminService();
