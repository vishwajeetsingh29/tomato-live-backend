import { createApp } from './app';
import { env } from './config/env';
import { logger } from './config/logger';
import { disconnectPrisma } from './database/prisma';
import { disconnectRedis } from './database/redis';
import { closeDispatchQueue } from './queues/dispatch.queue';
import { sseManager } from './realtime/sse.manager';
import { startDispatchWorker, type RunningDispatchWorker } from './workers/dispatch.worker';

const app = createApp();
let inProcessWorker: RunningDispatchWorker | null = null;

const server = app.listen(env.PORT, '0.0.0.0', () => {
  logger.info('Tomato Live API listening', { port: env.PORT, env: env.NODE_ENV });
  if (env.ENABLE_IN_PROCESS_WORKER) {
    inProcessWorker = startDispatchWorker(env.WORKER_CONCURRENCY);
    logger.info('In-process dispatch worker enabled', {
      concurrency: env.WORKER_CONCURRENCY,
    });
  }
});

async function shutdown(signal: string): Promise<void> {
  logger.info('Shutting down API server', { signal });
  server.close(async () => {
    if (inProcessWorker) {
      await inProcessWorker.stop();
    }
    await Promise.allSettled([
      sseManager.close(),
      closeDispatchQueue(),
      disconnectPrisma(),
      disconnectRedis(),
    ]);
    process.exit(0);
  });
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
