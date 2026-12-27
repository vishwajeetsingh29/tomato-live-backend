import type { Request, Response, NextFunction } from 'express';
import { type ZodType, ZodError } from 'zod';
import { BadRequestError } from '../utils/errors';

export function validateBody<T>(schema: ZodType<T>) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    try {
      req.body = schema.parse(req.body);
      next();
    } catch (err) {
      if (err instanceof ZodError) {
        next(new BadRequestError('Invalid request body', 'VALIDATION_ERROR', err.issues));
        return;
      }
      next(err);
    }
  };
}

export function validateParams<T>(schema: ZodType<T>) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    try {
      schema.parse(req.params);
      next();
    } catch (err) {
      if (err instanceof ZodError) {
        next(new BadRequestError('Invalid route parameters', 'VALIDATION_ERROR', err.issues));
        return;
      }
      next(err);
    }
  };
}
