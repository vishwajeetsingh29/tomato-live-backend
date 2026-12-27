import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/app';

const app = createApp();

describe('OpenAPI & Swagger docs tests', () => {
  it('serves /api/docs.json and /api/docs/', async () => {
    const jsonRes = await request(app).get('/api/docs.json');
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.body.openapi).toBe('3.0.3');
    expect(jsonRes.body.paths['/api/orders']).toBeDefined();
    expect(jsonRes.body.paths['/api/payments/webhook']).toBeDefined();
    expect(jsonRes.body.paths['/api/support/ask']).toBeDefined();

    const uiRes = await request(app).get('/api/docs/');
    expect(uiRes.status).toBe(200);
    expect(uiRes.text).toContain('Swagger UI');
  });
});
