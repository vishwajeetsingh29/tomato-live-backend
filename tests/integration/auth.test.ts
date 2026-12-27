import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/app';
import { prisma, disconnectPrisma } from '../../src/database/prisma';

const app = createApp();
const runSuffix = Date.now();

describe('Authentication integration tests (M1)', () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.user.deleteMany({
      where: {
        email: {
          endsWith: `.auth-${runSuffix}@tomato.test`,
        },
      },
    });
    await disconnectPrisma();
  });

  it('registers customer, restaurant, rider, and admin with bcrypt hashes and valid JWTs', async () => {
    const roles = [
      {
        email: `cust.auth-${runSuffix}@tomato.test`,
        password: 'Password123!',
        name: 'Alice Customer',
        role: 'CUSTOMER',
      },
      {
        email: `rest.auth-${runSuffix}@tomato.test`,
        password: 'Password123!',
        name: 'Bob Kitchen',
        role: 'RESTAURANT',
        lat: 12.9716,
        lng: 77.5946,
      },
      {
        email: `rider.auth-${runSuffix}@tomato.test`,
        password: 'Password123!',
        name: 'Charlie Rider',
        role: 'RIDER',
        capacity: 3,
      },
      {
        email: `admin.auth-${runSuffix}@tomato.test`,
        password: 'Password123!',
        name: 'Dana Admin',
        role: 'ADMIN',
      },
    ];

    for (const payload of roles) {
      const res = await request(app).post('/api/auth/register').send(payload);
      expect(res.status).toBe(201);
      expect(res.body.token).toBeTypeOf('string');
      expect(res.body.user.role).toBe(payload.role);
      expect(res.body.user.email).toBe(payload.email);
      expect(res.body.user.actorId).toBeTypeOf('string');
      expect(res.body.user.passwordHash).toBeUndefined();

      const meRes = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${res.body.token}`);
      expect(meRes.status).toBe(200);
      expect(meRes.body.user.email).toBe(payload.email);
    }

    const dbUser = await prisma.user.findUniqueOrThrow({
      where: { email: `rider.auth-${runSuffix}@tomato.test` },
      include: { rider: true },
    });
    expect(dbUser.passwordHash.startsWith('$2')).toBe(true);
    expect(dbUser.rider?.capacity).toBe(3);
  });

  it('rejects duplicate email registration with 409', async () => {
    const email = `dup.auth-${runSuffix}@tomato.test`;
    const first = await request(app).post('/api/auth/register').send({
      email,
      password: 'Password123!',
      name: 'First User',
    });
    expect(first.status).toBe(201);

    const second = await request(app).post('/api/auth/register').send({
      email,
      password: 'Password123!',
      name: 'Second User',
    });
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('EMAIL_ALREADY_EXISTS');
  });

  it('logs in with valid password and rejects wrong password', async () => {
    const email = `login.auth-${runSuffix}@tomato.test`;
    await request(app).post('/api/auth/register').send({
      email,
      password: 'Password123!',
      name: 'Login User',
    });

    const ok = await request(app).post('/api/auth/login').send({
      email,
      password: 'Password123!',
    });
    expect(ok.status).toBe(200);
    expect(ok.body.token).toBeTypeOf('string');

    const bad = await request(app).post('/api/auth/login').send({
      email,
      password: 'WrongPassword!',
    });
    expect(bad.status).toBe(401);
    expect(bad.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('returns consistent 400 validation errors and 401 on missing token', async () => {
    const badInput = await request(app).post('/api/auth/register').send({
      email: 'not-an-email',
      password: '123',
      name: '',
    });
    expect(badInput.status).toBe(400);
    expect(badInput.body.error.code).toBe('VALIDATION_ERROR');
    expect(Array.isArray(badInput.body.error.details)).toBe(true);

    const unauth = await request(app).get('/api/auth/me');
    expect(unauth.status).toBe(401);
    expect(unauth.body.error.code).toBe('MISSING_TOKEN');
  });
});
