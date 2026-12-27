import { getRedisClient } from '../database/redis';
import { logger } from '../config/logger';

export const ORDER_EVENTS_CHANNEL = 'order:events';

export interface OrderRealtimeEvent {
  type:
    | 'ORDER_STATUS_UPDATED'
    | 'RIDER_ASSIGNED'
    | 'RIDER_LOCATION_UPDATED';
  orderId: string;
  status?: string;
  riderId?: string | null;
  riderLocation?: {
    lat: number;
    lng: number;
    updatedAt: string;
  };
  timestamp: string;
}

export async function publishOrderEvent(event: OrderRealtimeEvent): Promise<void> {
  try {
    await getRedisClient().publish(ORDER_EVENTS_CHANNEL, JSON.stringify(event));
  } catch (err) {
    logger.warn('Failed to publish realtime order event', {
      orderId: event.orderId,
      type: event.type,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
