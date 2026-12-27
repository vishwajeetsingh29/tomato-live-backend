import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { Role } from '@prisma/client';
import { env } from '../config/env';
import { ForbiddenError, UnauthorizedError } from '../utils/errors';
import { getParam } from '../validators/common';

export interface AuthUser {
  userId: string;
  email: string;
  role: Role;
  actorId: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

interface RawJwtPayload extends jwt.JwtPayload {
  sub?: string;
  email?: string;
  role?: Role;
  actorId?: string;
}

export function verifyAccessToken(token: string): AuthUser {
  try {
    const decoded = jwt.verify(token, env.JWT_SECRET) as RawJwtPayload;
    if (!decoded.sub || !decoded.email || !decoded.role || !decoded.actorId) {
      throw new UnauthorizedError('Invalid token claims', 'INVALID_TOKEN');
    }
    return {
      userId: decoded.sub,
      email: decoded.email,
      role: decoded.role,
      actorId: decoded.actorId,
    };
  } catch (err) {
    if (err instanceof UnauthorizedError) {
      throw err;
    }
    throw new UnauthorizedError('Invalid or expired token', 'INVALID_TOKEN');
  }
}

export function authenticate(req: Request, _res: Response, next: NextFunction): void {
  const header = req.header('authorization');
  if (!header || !header.startsWith('Bearer ')) {
    next(new UnauthorizedError('Missing Bearer authorization header', 'MISSING_TOKEN'));
    return;
  }

  const token = header.slice('Bearer '.length).trim();
  if (!token) {
    next(new UnauthorizedError('Empty Bearer token', 'MISSING_TOKEN'));
    return;
  }

  try {
    req.user = verifyAccessToken(token);
    next();
  } catch (err) {
    next(err);
  }
}

export function authorize(...allowedRoles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(new UnauthorizedError('Authentication required', 'UNAUTHORIZED'));
      return;
    }
    if (!allowedRoles.includes(req.user.role)) {
      next(new ForbiddenError('Insufficient role permissions', 'FORBIDDEN'));
      return;
    }
    next();
  };
}

export function requireActorOwnership(paramName = 'id') {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(new UnauthorizedError('Authentication required', 'UNAUTHORIZED'));
      return;
    }
    if (req.user.role === Role.ADMIN) {
      next();
      return;
    }
    const targetId = getParam(req, paramName);
    if (!targetId || req.user.actorId !== targetId) {
      next(new ForbiddenError('You do not own this resource', 'FORBIDDEN'));
      return;
    }
    next();
  };
}
