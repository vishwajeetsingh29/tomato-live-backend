import Redis from 'ioredis';
import { env } from '../config/env';
import { logger } from '../config/logger';

let sharedRedis: Redis | null = null;

export function createRedisClient(name = 'default'): Redis {
  const client = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    lazyConnect: false,
  });

  client.on('error', (err) => {
    logger.error('Redis client error', { client: name, error: err.message });
  });

  return client;
}

export function getRedisClient(): Redis {
  if (!sharedRedis) {
    sharedRedis = createRedisClient('shared');
  }
  return sharedRedis;
}

export async function disconnectRedis(): Promise<void> {
  if (sharedRedis) {
    await sharedRedis.quit();
    sharedRedis = null;
  }
}
