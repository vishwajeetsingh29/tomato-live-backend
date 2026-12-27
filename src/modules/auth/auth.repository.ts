import { Role, type Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { RegisterInput } from './auth.validator';

export type UserWithProfiles = Prisma.UserGetPayload<{
  include: {
    customer: true;
    restaurant: true;
    rider: true;
  };
}>;

export class AuthRepository {
  async findUserByEmail(email: string): Promise<UserWithProfiles | null> {
    return prisma.user.findUnique({
      where: { email },
      include: {
        customer: true,
        restaurant: true,
        rider: true,
      },
    });
  }

  async findUserById(id: string): Promise<UserWithProfiles | null> {
    return prisma.user.findUnique({
      where: { id },
      include: {
        customer: true,
        restaurant: true,
        rider: true,
      },
    });
  }

  async createUserWithRoleProfile(
    input: RegisterInput,
    passwordHash: string,
  ): Promise<UserWithProfiles> {
    return prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email: input.email,
          passwordHash,
          name: input.name,
          role: input.role,
        },
      });

      if (input.role === Role.CUSTOMER) {
        await tx.customer.create({
          data: {
            userId: user.id,
            phone: input.phone,
            defaultAddress: input.defaultAddress,
            defaultLat: input.defaultLat,
            defaultLng: input.defaultLng,
          },
        });
      } else if (input.role === Role.RESTAURANT) {
        await tx.restaurant.create({
          data: {
            userId: user.id,
            name: input.restaurantName ?? input.name,
            address: input.address ?? 'Unspecified Address',
            lat: input.lat ?? 12.9716,
            lng: input.lng ?? 77.5946,
            avgPrepMinutes: input.avgPrepMinutes ?? 15,
          },
        });
      } else if (input.role === Role.RIDER) {
        await tx.rider.create({
          data: {
            userId: user.id,
            vehicleType: input.vehicleType ?? 'bike',
            capacity: input.capacity ?? 2,
          },
        });
      }

      const fullUser = await tx.user.findUniqueOrThrow({
        where: { id: user.id },
        include: {
          customer: true,
          restaurant: true,
          rider: true,
        },
      });

      return fullUser;
    });
  }
}

export const authRepository = new AuthRepository();
