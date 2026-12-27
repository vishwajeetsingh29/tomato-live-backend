import { z } from 'zod';
import { latSchema, lngSchema } from '../../validators/common';

export const riderLocationSchema = z.object({
  lat: latSchema,
  lng: lngSchema,
  heading: z.number().min(0).max(360).optional(),
  speed: z.number().min(0).max(200).optional(),
  timestamp: z.number().int().positive().optional(),
});

export type RiderLocationInput = z.infer<typeof riderLocationSchema>;
