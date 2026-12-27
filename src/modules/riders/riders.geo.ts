import { env } from '../../config/env';
import { getRedisClient } from '../../database/redis';

export const RIDERS_GEO_KEY = 'riders:geo';
export const RIDERS_LAST_SEEN_ZSET = 'riders:last_seen';

export function riderOnlineKey(riderId: string): string {
  return `rider:online:${riderId}`;
}

export function riderMetaKey(riderId: string): string {
  return `rider:meta:${riderId}`;
}

export function riderActiveOrdersKey(riderId: string): string {
  return `rider:active_orders:${riderId}`;
}

export interface RiderLocationMeta {
  riderId: string;
  lat: number;
  lng: number;
  lastSeenMs: number;
  online: boolean;
}

export interface NearestRiderCandidate {
  riderId: string;
  distanceKm: number;
}

export async function updateRiderLocationRedis(params: {
  riderId: string;
  lat: number;
  lng: number;
  nowMs?: number;
  ttlSeconds?: number;
}): Promise<{ wasOnline: boolean; activeOrderIds: string[]; lastSeenMs: number }> {
  const redis = getRedisClient();
  const nowMs = params.nowMs ?? Date.now();
  const ttlSeconds = params.ttlSeconds ?? env.RIDER_OFFLINE_SECONDS;

  const onlineKey = riderOnlineKey(params.riderId);
  const metaKey = riderMetaKey(params.riderId);
  const activeOrdersKey = riderActiveOrdersKey(params.riderId);

  const pipeline = redis.pipeline();
  pipeline.exists(onlineKey);
  pipeline.geoadd(RIDERS_GEO_KEY, params.lng, params.lat, params.riderId);
  pipeline.set(onlineKey, '1', 'EX', ttlSeconds);
  pipeline.hset(metaKey, {
    lat: String(params.lat),
    lng: String(params.lng),
    lastSeenMs: String(nowMs),
  });
  pipeline.expire(metaKey, Math.max(ttlSeconds * 10, 3600));
  pipeline.zadd(RIDERS_LAST_SEEN_ZSET, nowMs, params.riderId);
  pipeline.smembers(activeOrdersKey);

  const results = await pipeline.exec();
  const wasOnline = results?.[0]?.[1] === 1;
  const activeOrderIds = Array.isArray(results?.[6]?.[1])
    ? (results![6]![1] as string[])
    : [];

  return { wasOnline, activeOrderIds, lastSeenMs: nowMs };
}

export async function getRiderLocationRedis(
  riderId: string,
  nowMs = Date.now(),
): Promise<RiderLocationMeta | null> {
  const redis = getRedisClient();
  const pipeline = redis.pipeline();
  pipeline.get(riderOnlineKey(riderId));
  pipeline.hgetall(riderMetaKey(riderId));

  const results = await pipeline.exec();
  const onlineFlag = results?.[0]?.[1];
  const meta = results?.[1]?.[1] as Record<string, string> | undefined;

  if (!meta || meta.lat === undefined || meta.lng === undefined) {
    return null;
  }

  const lastSeenMs = Number(meta.lastSeenMs ?? 0);
  const isWithinWindow = nowMs - lastSeenMs <= env.RIDER_OFFLINE_SECONDS * 1000;

  return {
    riderId,
    lat: Number(meta.lat),
    lng: Number(meta.lng),
    lastSeenMs,
    online: onlineFlag === '1' && isWithinWindow,
  };
}

export async function findNearestOnlineRiders(params: {
  lat: number;
  lng: number;
  radiusKm?: number;
  count?: number;
}): Promise<NearestRiderCandidate[]> {
  const redis = getRedisClient();
  const radiusKm = params.radiusKm ?? env.DISPATCH_RADIUS_KM;
  const count = params.count ?? env.DISPATCH_MAX_CANDIDATES;

  const raw = (await redis.call(
    'GEOSEARCH',
    RIDERS_GEO_KEY,
    'FROMLONLAT',
    String(params.lng),
    String(params.lat),
    'BYRADIUS',
    String(radiusKm),
    'km',
    'ASC',
    'COUNT',
    String(count),
    'WITHDIST',
  )) as Array<[string, string]>;

  if (!Array.isArray(raw) || raw.length === 0) {
    return [];
  }

  const onlineKeys = raw.map(([riderId]) => riderOnlineKey(riderId));
  const onlineFlags = await redis.mget(...onlineKeys);

  const candidates: NearestRiderCandidate[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!entry) continue;
    if (onlineFlags[i] === '1') {
      candidates.push({
        riderId: entry[0],
        distanceKm: Number.parseFloat(entry[1]),
      });
    }
  }
  return candidates;
}

export async function findExpiredRiderIds(
  nowMs = Date.now(),
  offlineSeconds = env.RIDER_OFFLINE_SECONDS,
): Promise<string[]> {
  const redis = getRedisClient();
  const cutoff = nowMs - offlineSeconds * 1000;
  const staleIds = await redis.zrangebyscore(RIDERS_LAST_SEEN_ZSET, '-inf', `(${cutoff}`);
  if (staleIds.length === 0) {
    return [];
  }

  const pipeline = redis.pipeline();
  pipeline.zrem(RIDERS_GEO_KEY, ...staleIds);
  pipeline.zrem(RIDERS_LAST_SEEN_ZSET, ...staleIds);
  await pipeline.exec();

  return staleIds;
}

export async function addActiveOrderForRider(riderId: string, orderId: string): Promise<void> {
  const redis = getRedisClient();
  await redis.sadd(riderActiveOrdersKey(riderId), orderId);
}

export async function removeActiveOrderForRider(riderId: string, orderId: string): Promise<void> {
  const redis = getRedisClient();
  await redis.srem(riderActiveOrdersKey(riderId), orderId);
}
