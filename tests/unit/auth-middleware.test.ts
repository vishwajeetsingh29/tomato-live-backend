import { describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import { Role } from '@prisma/client';
import { authenticate, authorize, requireActorOwnership } from '../../src/middleware/auth';
import { signUserToken } from '../../src/modules/auth/auth.service';
import { ForbiddenError, UnauthorizedError } from '../../src/utils/errors';

function mockReq(overrides: Partial<Request> = {}): Request {
  return {
    header: () => undefined,
    params: {},
    ...overrides,
  } as unknown as Request;
}

describe('Auth & RBAC middleware unit tests', () => {
  it('rejects requests without Bearer token', () => {
    const req = mockReq();
    const next = vi.fn();
    authenticate(req, {} as Response, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0]?.[0]).toBeInstanceOf(UnauthorizedError);
  });

  it('verifies valid JWT token and attaches req.user', () => {
    const token = signUserToken({
      userId: '11111111-1111-4111-8111-111111111111',
      email: 'rider@test.com',
      role: Role.RIDER,
      actorId: '22222222-2222-4222-8222-222222222222',
    });
    const req = mockReq({
      header: ((name: string) => (name.toLowerCase() === 'authorization' ? `Bearer ${token}` : undefined)) as Request['header'],
    });
    const next = vi.fn();
    authenticate(req, {} as Response, next);
    expect(next).toHaveBeenCalledWith();
    expect(req.user?.role).toBe(Role.RIDER);
    expect(req.user?.actorId).toBe('22222222-2222-4222-8222-222222222222');
  });

  it('enforces role authorization and actor ownership', () => {
    const nextRole = vi.fn();
    const reqCustomer = mockReq({
      user: {
        userId: 'u1',
        email: 'c@test.com',
        role: Role.CUSTOMER,
        actorId: 'cust-1',
      },
      params: { id: 'cust-2' },
    });

    authorize(Role.RIDER, Role.ADMIN)(reqCustomer, {} as Response, nextRole);
    expect(nextRole.mock.calls[0]?.[0]).toBeInstanceOf(ForbiddenError);

    const nextOwner = vi.fn();
    requireActorOwnership('id')(reqCustomer, {} as Response, nextOwner);
    expect(nextOwner.mock.calls[0]?.[0]).toBeInstanceOf(ForbiddenError);

    const nextOwnerPass = vi.fn();
    reqCustomer.params = { id: 'cust-1' };
    requireActorOwnership('id')(reqCustomer, {} as Response, nextOwnerPass);
    expect(nextOwnerPass).toHaveBeenCalledWith();

    const nextAdmin = vi.fn();
    const reqAdmin = mockReq({
      user: {
        userId: 'u-admin',
        email: 'admin@test.com',
        role: Role.ADMIN,
        actorId: 'u-admin',
      },
      params: { id: 'cust-2' },
    });
    requireActorOwnership('id')(reqAdmin, {} as Response, nextAdmin);
    expect(nextAdmin).toHaveBeenCalledWith();
  });
});
