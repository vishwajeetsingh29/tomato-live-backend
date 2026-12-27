import { describe, expect, it } from 'vitest';
import { env, loadEnv } from '../../src/config/env';
import { getBullMqConnectionOptions } from '../../src/queues/dispatch.queue';

describe('Deployment configuration unit tests', () => {
  it('supports ENABLE_IN_PROCESS_WORKER toggle defaulting to false', () => {
    expect(loadEnv({}).ENABLE_IN_PROCESS_WORKER).toBe(false);
    expect(loadEnv({ ENABLE_IN_PROCESS_WORKER: 'true' }).ENABLE_IN_PROCESS_WORKER).toBe(true);
  });

  it('parses rediss TLS and auth credentials in BullMQ connection options', () => {
    const prev = env.REDIS_URL;
    try {
      env.REDIS_URL = 'rediss://default:secret@redis.render.internal:6380';
      const opts = getBullMqConnectionOptions();
      expect(opts.host).toBe('redis.render.internal');
      expect(opts.port).toBe(6380);
      expect(opts.username).toBe('default');
      expect(opts.password).toBe('secret');
      expect(opts.tls).toEqual({});
    } finally {
      env.REDIS_URL = prev;
    }
  });
});
