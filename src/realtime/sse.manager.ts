import type { Request, Response } from 'express';
import type Redis from 'ioredis';
import { logger } from '../config/logger';
import { createRedisClient } from '../database/redis';
import { trackingService } from '../modules/tracking/tracking.service';
import { ORDER_EVENTS_CHANNEL, type OrderRealtimeEvent } from './events';

interface SseClient {
  res: Response;
  heartbeatTimer: NodeJS.Timeout;
  cleanup: () => void;
}

class SseManager {
  private readonly clientsByOrder = new Map<string, Set<SseClient>>();
  private subscriber: Redis | null = null;
  private initializing: Promise<void> | null = null;

  private async ensureSubscriber(): Promise<void> {
    if (this.subscriber) return;
    if (this.initializing) {
      await this.initializing;
      return;
    }

    this.initializing = (async () => {
      const sub = createRedisClient('sse-sub');
      sub.on('message', (channel, rawMessage) => {
        if (channel !== ORDER_EVENTS_CHANNEL) return;
        void this.handleRealtimeMessage(rawMessage);
      });
      await sub.subscribe(ORDER_EVENTS_CHANNEL);
      this.subscriber = sub;
      this.initializing = null;
    })();

    await this.initializing;
  }

  private async handleRealtimeMessage(rawMessage: string): Promise<void> {
    let event: OrderRealtimeEvent;
    try {
      event = JSON.parse(rawMessage) as OrderRealtimeEvent;
    } catch {
      return;
    }

    const clients = this.clientsByOrder.get(event.orderId);
    if (!clients || clients.size === 0) {
      return;
    }

    try {
      const snapshot = await trackingService.getTrackingSnapshot(event.orderId);
      if (!snapshot) return;

      const payload = `event: tracking_update\ndata: ${JSON.stringify(snapshot)}\n\n`;
      for (const client of Array.from(clients)) {
        try {
          client.res.write(payload);
        } catch {
          client.cleanup();
        }
      }
    } catch (err) {
      logger.warn('Failed to push SSE tracking update', {
        orderId: event.orderId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async attachStream(orderId: string, req: Request, res: Response): Promise<void> {
    await this.ensureSubscriber();

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const heartbeatTimer = setInterval(() => {
      try {
        res.write(': keepalive\n\n');
      } catch {
        client.cleanup();
      }
    }, 15000);
    heartbeatTimer.unref?.();

    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(heartbeatTimer);

      const group = this.clientsByOrder.get(orderId);
      if (group) {
        group.delete(client);
        if (group.size === 0) {
          this.clientsByOrder.delete(orderId);
        }
      }
    };

    const client: SseClient = { res, heartbeatTimer, cleanup };
    let group = this.clientsByOrder.get(orderId);
    if (!group) {
      group = new Set<SseClient>();
      this.clientsByOrder.set(orderId, group);
    }
    group.add(client);

    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);

    const initial = await trackingService.getTrackingSnapshot(orderId);
    if (initial && !cleaned) {
      res.write(`event: tracking_snapshot\ndata: ${JSON.stringify(initial)}\n\n`);
    }
  }

  getActiveClientCount(orderId?: string): number {
    if (orderId) {
      return this.clientsByOrder.get(orderId)?.size ?? 0;
    }
    let total = 0;
    for (const set of this.clientsByOrder.values()) {
      total += set.size;
    }
    return total;
  }

  async close(): Promise<void> {
    for (const group of Array.from(this.clientsByOrder.values())) {
      for (const client of Array.from(group)) {
        client.cleanup();
        try {
          client.res.end();
        } catch {
          // ignore closed stream errors
        }
      }
    }
    this.clientsByOrder.clear();

    if (this.subscriber) {
      const sub = this.subscriber;
      this.subscriber = null;
      await sub.unsubscribe(ORDER_EVENTS_CHANNEL).catch(() => undefined);
      await sub.quit().catch(() => undefined);
    }
  }
}

export const sseManager = new SseManager();
