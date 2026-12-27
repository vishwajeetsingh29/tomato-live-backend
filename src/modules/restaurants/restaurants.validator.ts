import { z } from 'zod';

export const createMenuItemSchema = z.object({
  name: z.string().trim().min(1, 'Menu item name is required').max(150),
  description: z.string().trim().max(500).optional(),
  price: z.number().int('Price must be integer minor units').min(0),
  isAvailable: z.boolean().optional().default(true),
});

export type CreateMenuItemInput = z.infer<typeof createMenuItemSchema>;
