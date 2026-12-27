import { NotFoundError } from '../../utils/errors';
import { publishOrderEvent } from '../../realtime/events';
import {
  findExpiredRiderIds,
  getRiderLocationRedis,
  updateRiderLocationRedis,
} from './riders.geo';
import { ridersRepository } from './riders.repository';
import type { RiderLocationInput } from './riders.validator';

export class RidersService {
  async ingestLocation(riderId: string, input: RiderLocationInput) {
    const nowMs = Date.now();
    const result = await updateRiderLocationRedis({
      riderId,
      lat: input.lat,
      lng: input.lng,
      nowMs,
    });

    // Only write to PostgreSQL when transitioning offline -> online, NOT on every 5s ping.
    if (!result.wasOnline) {
      const existing = await ridersRepository.findById(riderId);
      if (!existing) {
        throw new NotFoundError('Rider not found', 'RIDER_NOT_FOUND');
      }
      await ridersRepository.markRiderOnline(riderId, new Date(nowMs));
    }

    const updatedAtIso = new Date(nowMs).toISOString();
    if (result.activeOrderIds.length > 0) {
      await Promise.all(
        result.activeOrderIds.map((orderId) =>
          publishOrderEvent({
            type: 'RIDER_LOCATION_UPDATED',
            orderId,
            riderId,
            riderLocation: {
              lat: input.lat,
              lng: input.lng,
              updatedAt: updatedAtIso,
            },
            timestamp: updatedAtIso,
          }),
        ),
      );
    }

    return {
      riderId,
      lat: input.lat,
      lng: input.lng,
      online: true,
      lastSeenAt: updatedAtIso,
    };
  }

  async getLocationAndStatus(riderId: string) {
    const rider = await ridersRepository.findById(riderId);
    if (!rider) {
      throw new NotFoundError('Rider not found', 'RIDER_NOT_FOUND');
    }
    const geo = await getRiderLocationRedis(riderId);
    return {
      riderId,
      isOnline: geo?.online ?? false,
      lat: geo?.lat ?? null,
      lng: geo?.lng ?? null,
      lastSeenAt: geo ? new Date(geo.lastSeenMs).toISOString() : rider.lastSeenAt,
      capacity: rider.capacity,
      reservedLoad: rider.reservedLoad,
    };
  }

  async sweepOfflineRiders(nowMs = Date.now()): Promise<number> {
    const expiredIds = await findExpiredRiderIds(nowMs);
    if (expiredIds.length === 0) {
      return 0;
    }
    return ridersRepository.markRidersOffline(expiredIds);
  }
}

export const ridersService = new RidersService();
