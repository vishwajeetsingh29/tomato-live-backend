import { Queue } from 'bullmq';
import { OutboxStatus } from '@prisma/client';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { prisma } from '../database/prisma';
import { registerOutboxNotifier } from './outbox-notifier';

export const DISPATCH_QUEUE_NAME = 'tomato-dispatch';

export interface DispatchOrderJobData {
  orderId: string;
  attemptNumber: number;
}

export interface ExpireOfferJobData {
  offerId: string;
  orderId: string;
  riderId: string;
}

let dispatchQueue: Queue | null = null;

export function getBullMqConnectionOptions() {
  const parsed = new URL(env.REDIS_URL);
  return {
    host: parsed.hostname || '127.0.0.1',
    port: Number(parsed.port || 6379),
    username: parsed.username || undefined,
    password: parsed.password || undefined,
    tls: parsed.protocol === 'rediss:' ? {} : undefined,
    maxRetriesPerRequest: null,
  };
}

export function getDispatchQueue(): Queue {
  if (!dispatchQueue) {
    dispatchQueue = new Queue(DISPATCH_QUEUE_NAME, {
      connection: getBullMqConnectionOptions(),
      defaultJobOptions: {
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: 500,
        },
        removeOnComplete: { count: 200 },
        removeOnFail: { count: 200 },
      },
    });
    dispatchQueue.on('error', (err) => {
      logger.error('Dispatch queue error', { error: err.message });
    });
  }
  return dispatchQueue;
}

export async function closeDispatchQueue(): Promise<void> {
  if (dispatchQueue) {
    await dispatchQueue.close();
    dispatchQueue = null;
  }
}

export async function enqueueDispatchOrder(
  orderId: string,
  attemptNumber = 1,
): Promise<void> {
  const queue = getDispatchQueue();
  await queue.add(
    'dispatch-order',
    { orderId, attemptNumber } satisfies DispatchOrderJobData,
    {
      jobId: `dispatch__${orderId}__${attemptNumber}`,
    },
  );
}

export async function enqueueOfferExpiry(
  data: ExpireOfferJobData,
  delayMs = env.OFFER_TIMEOUT_MS,
): Promise<void> {
  const queue = getDispatchQueue();
  await queue.add('expire-offer', data, {
    delay: Math.max(10, delayMs),
    jobId: `expire__${data.offerId}`,
  });
}

interface OutboxRow {
  id: string;
  event_type: string;
  payload: unknown;
}

async function dispatchOutboxRow(row: OutboxRow): Promise<void> {
  if (row.event_type === 'DISPATCH_ORDER') {
    const payload = row.payload as Partial<DispatchOrderJobData>;
    if (payload.orderId) {
      await enqueueDispatchOrder(payload.orderId, payload.attemptNumber ?? 1);
    }
  }
}

/**
 * Claims and publishes one outbox event by ID immediately after transaction commit.
 */
export async function publishOutboxEventById(eventId: string): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<OutboxRow[]>`
      SELECT id, event_type, payload
      FROM outbox_events
      WHERE id = ${eventId}::uuid
        AND status = 'PENDING'::"OutboxStatus"
      FOR UPDATE SKIP LOCKED
    `;
    const row = rows[0];
    if (!row) {
      return false;
    }

    await dispatchOutboxRow(row);

    await tx.outboxEvent.update({
      where: { id: row.id },
      data: {
        status: OutboxStatus.PUBLISHED,
        publishedAt: new Date(),
        attempts: { increment: 1 },
      },
    });
    return true;
  });
}

/**
 * Polls pending outbox events in batches using FOR UPDATE SKIP LOCKED.
 */
export async function pollPendingOutboxEvents(batchSize = 20): Promise<number> {
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<OutboxRow[]>`
      SELECT id, event_type, payload
      FROM outbox_events
      WHERE status = 'PENDING'::"OutboxStatus"
        AND available_at <= NOW()
      ORDER BY created_at ASC
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    `;

    let publishedCount = 0;
    for (const row of rows) {
      try {
        await dispatchOutboxRow(row);
        await tx.outboxEvent.update({
          where: { id: row.id },
          data: {
            status: OutboxStatus.PUBLISHED,
            publishedAt: new Date(),
            attempts: { increment: 1 },
          },
        });
        publishedCount += 1;
      } catch (err) {
        logger.error('Failed to publish outbox event', {
          outboxId: row.id,
          error: err instanceof Error ? err.message : String(err),
        });
        await tx.outboxEvent.update({
          where: { id: row.id },
          data: {
            attempts: { increment: 1 },
            availableAt: new Date(Date.now() + 2000),
            lastError: err instanceof Error ? err.message : String(err),
          },
        });
      }
    }
    return publishedCount;
  });
}

export function initializeOutboxPublisher(): void {
  registerOutboxNotifier(async (eventId) => {
    await publishOutboxEventById(eventId);
  });
}
