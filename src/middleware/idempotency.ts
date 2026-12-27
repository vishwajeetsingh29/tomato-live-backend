import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { IdempotencyStatus, Prisma } from '@prisma/client';
import { prisma } from '../database/prisma';
import { BadRequestError, ConflictError, UnprocessableError } from '../utils/errors';

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`)
    .join(',')}}`;
}

export function hashRequestPayload(body: unknown): string {
  return crypto.createHash('sha256').update(canonicalStringify(body ?? {})).digest('hex');
}

/**
 * Wraps an Express route handler to enforce Idempotency-Key semantics backed by PostgreSQL.
 */
export function withIdempotency(
  handler: (req: Request, res: Response) => Promise<{ statusCode: number; body: unknown }>,
) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const rawKey = req.header('Idempotency-Key') ?? req.header('idempotency-key');
    const idempotencyKey = rawKey?.trim();
    if (!idempotencyKey) {
      next(new BadRequestError('Idempotency-Key header is required', 'MISSING_IDEMPOTENCY_KEY'));
      return;
    }
    if (idempotencyKey.length > 255) {
      next(new BadRequestError('Idempotency-Key header is too long', 'INVALID_IDEMPOTENCY_KEY'));
      return;
    }

    const actorId = req.user?.actorId ?? 'anonymous';
    const method = req.method.toUpperCase();
    const path = `${req.baseUrl}${req.path}`;
    const requestHash = hashRequestPayload(req.body);
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    let recordId: string | null = null;

    try {
      const created = await prisma.idempotencyKey.create({
        data: {
          actorId,
          method,
          path,
          idempotencyKey,
          requestHash,
          status: IdempotencyStatus.IN_PROGRESS,
          expiresAt,
        },
        select: { id: true },
      });
      recordId = created.id;
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        const existing = await prisma.idempotencyKey.findUnique({
          where: {
            actorId_method_path_idempotencyKey: {
              actorId,
              method,
              path,
              idempotencyKey,
            },
          },
        });

        if (!existing) {
          next(new ConflictError('Duplicate request in progress', 'IDEMPOTENCY_CONFLICT'));
          return;
        }
        if (existing.requestHash !== requestHash) {
          next(
            new UnprocessableError(
              'Idempotency-Key was reused with a different request payload',
              'IDEMPOTENCY_KEY_MISMATCH',
            ),
          );
          return;
        }
        if (existing.status === IdempotencyStatus.IN_PROGRESS) {
          next(
            new ConflictError(
              'A request with this Idempotency-Key is currently in progress',
              'IDEMPOTENCY_IN_PROGRESS',
            ),
          );
          return;
        }

        res.status(existing.responseStatus ?? 200).json(existing.responseBody);
        return;
      }
      next(err);
      return;
    }

    try {
      const result = await handler(req, res);
      await prisma.idempotencyKey.update({
        where: { id: recordId },
        data: {
          status: IdempotencyStatus.COMPLETED,
          responseStatus: result.statusCode,
          responseBody: result.body as Prisma.InputJsonValue,
        },
      });
      res.status(result.statusCode).json(result.body);
    } catch (err) {
      await prisma.idempotencyKey
        .delete({ where: { id: recordId } })
        .catch(() => undefined);
      next(err);
    }
  };
}
