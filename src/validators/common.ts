import { z } from 'zod';
import type { Request } from 'express';

export const uuidSchema = z.string().uuid('Must be a valid UUID');

export const latSchema = z.number().finite().min(-90).max(90);
export const lngSchema = z.number().finite().min(-180).max(180);

export const idParamSchema = z.object({
  id: uuidSchema,
});

export function getParam(req: Request, key: string): string {
  const value = req.params[key];
  return Array.isArray(value) ? value[0] : (value ?? '');
}
