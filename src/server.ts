import { createApp } from './app';
import { env } from './config/env';
import { logger } from './config/logger';
import { disconnectPrisma } from './database/prisma';
import { disconnectRedis } from './database/redis';
import { closeDispatchQueue } from './queues/dispatch.queue';
import { sseManager } from './realtime/sse.manager';

const app = createApp();

const server = app.listen(env.PORT, () => {
  logger.info('Tomato Live API listening', { port: env.PORT, env: env.NODE_ENV });
});

async function shutdown(signal: string): Promise<void> {
  logger.info('Shutting down API server', { signal });
  server.close(async () => {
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
