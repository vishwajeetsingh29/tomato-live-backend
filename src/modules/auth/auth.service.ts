import bcrypt from 'bcrypt';
import jwt, { type SignOptions } from 'jsonwebtoken';
import { Role } from '@prisma/client';
import { env } from '../../config/env';
import { ConflictError, NotFoundError, UnauthorizedError } from '../../utils/errors';
import { authRepository, type UserWithProfiles } from './auth.repository';
import type { LoginInput, RegisterInput } from './auth.validator';

export interface PublicUserView {
  id: string;
  email: string;
  name: string;
  role: Role;
  actorId: string;
  profile: Record<string, unknown> | null;
}

export interface AuthResponse {
  token: string;
  user: PublicUserView;
}

export function resolveActorId(user: UserWithProfiles): string {
  switch (user.role) {
    case Role.CUSTOMER:
      return user.customer?.id ?? user.id;
    case Role.RESTAURANT:
      return user.restaurant?.id ?? user.id;
    case Role.RIDER:
      return user.rider?.id ?? user.id;
    case Role.ADMIN:
      return user.id;
  }
}

export function signUserToken(params: {
  userId: string;
  email: string;
  role: Role;
  actorId: string;
}): string {
  const options: SignOptions = {
    expiresIn: env.JWT_EXPIRES_IN as SignOptions['expiresIn'],
  };
  return jwt.sign(
    {
      sub: params.userId,
      email: params.email,
      role: params.role,
      actorId: params.actorId,
    },
    env.JWT_SECRET,
    options,
  );
}

function toPublicUser(user: UserWithProfiles): PublicUserView {
  const actorId = resolveActorId(user);
  let profile: Record<string, unknown> | null = null;
  if (user.role === Role.CUSTOMER && user.customer) {
    profile = { ...user.customer };
  } else if (user.role === Role.RESTAURANT && user.restaurant) {
    profile = { ...user.restaurant };
  } else if (user.role === Role.RIDER && user.rider) {
    profile = { ...user.rider };
  }

  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    actorId,
    profile,
  };
}

export class AuthService {
  async register(input: RegisterInput): Promise<AuthResponse> {
    const existing = await authRepository.findUserByEmail(input.email);
    if (existing) {
      throw new ConflictError('Email is already registered', 'EMAIL_ALREADY_EXISTS');
    }

    const passwordHash = await bcrypt.hash(input.password, env.BCRYPT_ROUNDS);
    const created = await authRepository.createUserWithRoleProfile(input, passwordHash);
    const actorId = resolveActorId(created);
    const token = signUserToken({
      userId: created.id,
      email: created.email,
      role: created.role,
      actorId,
    });

    return {
      token,
      user: toPublicUser(created),
    };
  }

  async login(input: LoginInput): Promise<AuthResponse> {
    const user = await authRepository.findUserByEmail(input.email);
    if (!user) {
      throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
    }

    const passwordValid = await bcrypt.compare(input.password, user.passwordHash);
    if (!passwordValid) {
      throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
    }

    const actorId = resolveActorId(user);
    const token = signUserToken({
      userId: user.id,
      email: user.email,
      role: user.role,
      actorId,
    });

    return {
      token,
      user: toPublicUser(user),
    };
  }

  async getMe(userId: string): Promise<PublicUserView> {
    const user = await authRepository.findUserById(userId);
    if (!user) {
      throw new NotFoundError('User not found', 'USER_NOT_FOUND');
    }
    return toPublicUser(user);
  }
}

export const authService = new AuthService();
