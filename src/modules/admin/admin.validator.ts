import { z } from 'zod';
import { latSchema, lngSchema } from '../../validators/common';

export const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(1000).default(10),
  restaurants: z.number().int().min(0).max(200).default(5),
  customers: z.number().int().min(0).max(2000).default(20),
  near: z.object({
    lat: latSchema,
    lng: lngSchema,
  }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

export type EvalActorsInput = z.infer<typeof evalActorsSchema>;
