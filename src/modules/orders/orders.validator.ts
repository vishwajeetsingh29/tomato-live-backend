import { z } from 'zod';
import { OrderStatus } from '@prisma/client';
import { latSchema, lngSchema, uuidSchema } from '../../validators/common';

export const createOrderSchema = z.object({
  restaurantId: uuidSchema,
  customerId: uuidSchema.optional(),
  items: z
    .array(
      z.object({
        menuItemId: uuidSchema,
        quantity: z.number().int().min(1).max(50),
      }),
    )
    .min(1, 'Order must include at least one item')
    .max(50),
  deliveryLat: latSchema,
  deliveryLng: lngSchema,
  deliveryAddress: z.string().trim().min(1, 'Delivery address is required').max(300),
});

export const updateOrderStatusSchema = z.object({
  status: z.enum([
    OrderStatus.ACCEPTED,
    OrderStatus.READY,
    OrderStatus.PICKED_UP,
    OrderStatus.DELIVERED,
    OrderStatus.CANCELLED,
  ]),
  reason: z.string().trim().max(300).optional(),
});

export type CreateOrderInput = z.infer<typeof createOrderSchema>;
export type UpdateOrderStatusInput = z.infer<typeof updateOrderStatusSchema>;
