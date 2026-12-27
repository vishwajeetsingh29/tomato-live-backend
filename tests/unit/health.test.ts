import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv } from '../../src/config/env';

describe('Phase 2 bootstrap', () => {
  it('validates environment defaults cleanly', () => {
    const cfg = loadEnv({});
    expect(cfg.PORT).toBe(3000);
    expect(cfg.PAYMENT_WEBHOOK_SECRET).toBe('whsec_aiopen_r2_test');
    expect(cfg.WORKER_CONCURRENCY).toBe(1);
    expect(cfg.RIDER_OFFLINE_SECONDS).toBe(60);
  });

  it('serves GET /health and GET / cleanly', async () => {
    const app = createApp();
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.service).toBe('tomato-live-api');

    const rootJson = await request(app).get('/').set('Accept', 'application/json');
    expect(rootJson.status).toBe(200);
    expect(rootJson.body.docs).toBe('/api/docs');

    const rootHtml = await request(app).get('/').set('Accept', 'text/html');
    expect(rootHtml.status).toBe(302);
    expect(rootHtml.headers.location).toBe('/api/docs');
  });
});
