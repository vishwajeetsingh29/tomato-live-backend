import { z } from 'zod';
import { Role } from '@prisma/client';
import { latSchema, lngSchema } from '../../validators/common';

const roleSchema = z
  .string()
  .trim()
  .transform((v) => v.toUpperCase())
  .pipe(z.enum([Role.CUSTOMER, Role.RESTAURANT, Role.RIDER, Role.ADMIN]));

export const registerSchema = z.object({
  email: z
    .string()
    .trim()
    .email('Valid email is required')
    .transform((s) => s.toLowerCase()),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128),
  name: z.string().trim().min(1, 'Name is required').max(120),
  role: roleSchema.default(Role.CUSTOMER),
  // Customer optional fields
  phone: z.string().trim().max(30).optional(),
  defaultAddress: z.string().trim().max(300).optional(),
  defaultLat: latSchema.optional(),
  defaultLng: lngSchema.optional(),
  // Restaurant optional fields
  restaurantName: z.string().trim().min(1).max(150).optional(),
  address: z.string().trim().max(300).optional(),
  lat: latSchema.optional(),
  lng: lngSchema.optional(),
  avgPrepMinutes: z.number().int().min(1).max(180).optional(),
  // Rider optional fields
  vehicleType: z.string().trim().max(50).optional(),
  capacity: z.number().int().min(1).max(20).optional(),
});

export const loginSchema = z.object({
  email: z
    .string()
    .trim()
    .email('Valid email is required')
    .transform((s) => s.toLowerCase()),
  password: z.string().min(1, 'Password is required'),
});

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
