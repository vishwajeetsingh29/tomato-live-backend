import fs from 'node:fs';
import { Worker, type Job } from 'bullmq';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { disconnectPrisma } from '../database/prisma';
import { disconnectRedis } from '../database/redis';
import { dispatchService } from '../modules/dispatch/dispatch.service';
import { ridersService } from '../modules/riders/riders.service';
import {
  DISPATCH_QUEUE_NAME,
  closeDispatchQueue,
  getBullMqConnectionOptions,
  initializeOutboxPublisher,
  pollPendingOutboxEvents,
  type DispatchOrderJobData,
  type ExpireOfferJobData,
} from '../queues/dispatch.queue';

const HEARTBEAT_FILE = '/tmp/worker.heartbeat';

function writeHeartbeat(): void {
  try {
    fs.writeFileSync(HEARTBEAT_FILE, String(Date.now()), 'utf8');
  } catch (err) {
    logger.warn('Failed to write worker heartbeat', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export interface RunningDispatchWorker {
  worker: Worker;
  stop: () => Promise<void>;
}

export function startDispatchWorker(concurrency = env.WORKER_CONCURRENCY): RunningDispatchWorker {
  initializeOutboxPublisher();

  const worker = new Worker(
    DISPATCH_QUEUE_NAME,
    async (job: Job) => {
      if (job.name === 'dispatch-order') {
        const data = job.data as DispatchOrderJobData;
        await dispatchService.dispatchOrder(data.orderId, data.attemptNumber);
        return;
      }
      if (job.name === 'expire-offer') {
        const data = job.data as ExpireOfferJobData;
        await dispatchService.handleOfferExpiry(data.offerId);
      }
    },
    {
      connection: getBullMqConnectionOptions(),
      concurrency,
    },
  );

  worker.on('failed', (job, err) => {
    logger.error('Dispatch worker job failed', {
      jobId: job?.id,
      name: job?.name,
      error: err.message,
    });
  });

  worker.on('error', (err) => {
    logger.error('Dispatch worker Redis error', {
      error: err.message,
    });
  });

  let outboxBusy = false;
  const outboxTimer = setInterval(() => {
    if (outboxBusy) return;
    outboxBusy = true;
    void pollPendingOutboxEvents(20)
      .catch((err) => {
        logger.error('Outbox poll failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        outboxBusy = false;
      });
  }, env.OUTBOX_POLL_INTERVAL_MS);

  let sweepBusy = false;
  const sweepTimer = setInterval(() => {
    if (sweepBusy) return;
    sweepBusy = true;
    void ridersService
      .sweepOfflineRiders()
      .catch((err) => {
        logger.error('Offline rider sweep failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        sweepBusy = false;
      });
  }, env.RIDER_SWEEP_INTERVAL_MS);

  const heartbeatTimer = setInterval(writeHeartbeat, 10000);
  writeHeartbeat();

  const stop = async (): Promise<void> => {
    clearInterval(outboxTimer);
    clearInterval(sweepTimer);
    clearInterval(heartbeatTimer);
    await worker.close();
  };

  return { worker, stop };
}

if (require.main === module) {
  const running = startDispatchWorker(env.WORKER_CONCURRENCY);
  logger.info('Tomato Live dispatch worker listening', {
    concurrency: env.WORKER_CONCURRENCY,
    env: env.NODE_ENV,
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info('Shutting down dispatch worker', { signal });
    await running.stop();
    await Promise.allSettled([closeDispatchQueue(), disconnectRedis(), disconnectPrisma()]);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}
