import crypto from 'node:crypto';
import { PaymentEventStatus, PaymentStatus } from '@prisma/client';
import { env } from '../../config/env';
import { prisma } from '../../database/prisma';
import { BadRequestError, ConflictError, NotFoundError, UnprocessableError } from '../../utils/errors';
import { verifyWebhookSignature } from '../../utils/crypto';
import { paymentsRepository } from './payments.repository';
import { paymentWebhookSchema } from './payments.validator';

const SUCCESS_TYPES = new Set(['payment.succeeded', 'payment_intent.succeeded', 'paid']);
const FAILURE_TYPES = new Set(['payment.failed', 'payment_intent.payment_failed', 'failed']);

export interface WebhookResult {
  received: boolean;
  duplicate?: boolean;
  alreadyPaid?: boolean;
  eventId: string;
  orderId: string;
  paymentStatus: PaymentStatus;
}

export class PaymentsService {
  async handleWebhook(params: {
    rawBody: Buffer;
    signatureHeader: string | undefined;
    nowSeconds?: number;
  }): Promise<WebhookResult> {
    if (!Buffer.isBuffer(params.rawBody)) {
      throw new BadRequestError('Raw request body buffer is required', 'INVALID_RAW_BODY');
    }

    const verified = verifyWebhookSignature({
      secret: env.PAYMENT_WEBHOOK_SECRET,
      signatureHeader: params.signatureHeader,
      rawBody: params.rawBody,
      nowSeconds: params.nowSeconds,
      toleranceSeconds: env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS,
    });

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(params.rawBody.toString('utf8'));
    } catch {
      throw new BadRequestError('Invalid JSON payload in webhook body', 'INVALID_JSON');
    }

    const payload = paymentWebhookSchema.parse(parsedJson);
    const payloadHash = crypto.createHash('sha256').update(params.rawBody).digest('hex');

    const outcome = await prisma.$transaction(async (tx) => {
      const order = await paymentsRepository.lockOrderForUpdate(tx, payload.orderId);
      if (!order) {
        return { kind: 'ORDER_NOT_FOUND' as const };
      }

      if (SUCCESS_TYPES.has(payload.type)) {
        if (payload.amount !== order.total) {
          return {
            kind: 'AMOUNT_MISMATCH' as const,
            expected: order.total,
            received: payload.amount,
          };
        }

        if (order.payment_status === PaymentStatus.PAID) {
          const inserted = await paymentsRepository.tryReservePaymentEvent(tx, {
            eventId: payload.eventId,
            orderId: order.id,
            eventType: payload.type,
            amount: payload.amount,
            status: PaymentEventStatus.IGNORED,
            signatureTimestamp: verified.timestamp,
            payloadHash,
            reason: 'ORDER_ALREADY_PAID',
          });
          return {
            kind: inserted ? ('ALREADY_PAID' as const) : ('DUPLICATE_EVENT' as const),
            paymentStatus: order.payment_status,
          };
        }

        const inserted = await paymentsRepository.tryReservePaymentEvent(tx, {
          eventId: payload.eventId,
          orderId: order.id,
          eventType: payload.type,
          amount: payload.amount,
          status: PaymentEventStatus.PROCESSED,
          signatureTimestamp: verified.timestamp,
          payloadHash,
        });

        if (!inserted) {
          return {
            kind: 'DUPLICATE_EVENT' as const,
            paymentStatus: order.payment_status,
          };
        }

        await paymentsRepository.markOrderPaid(
          tx,
          order.id,
          payload.amount,
          payload.currency,
          payload.providerRef ?? payload.eventId,
        );

        return {
          kind: 'PAID' as const,
          paymentStatus: PaymentStatus.PAID,
        };
      }

      if (FAILURE_TYPES.has(payload.type)) {
        const inserted = await paymentsRepository.tryReservePaymentEvent(tx, {
          eventId: payload.eventId,
          orderId: order.id,
          eventType: payload.type,
          amount: payload.amount,
          status:
            order.payment_status === PaymentStatus.PAID
              ? PaymentEventStatus.IGNORED
              : PaymentEventStatus.PROCESSED,
          signatureTimestamp: verified.timestamp,
          payloadHash,
          reason: order.payment_status === PaymentStatus.PAID ? 'ORDER_ALREADY_PAID' : undefined,
        });

        if (!inserted) {
          return {
            kind: 'DUPLICATE_EVENT' as const,
            paymentStatus: order.payment_status,
          };
        }

        if (order.payment_status === PaymentStatus.PENDING) {
          await paymentsRepository.markOrderFailed(
            tx,
            order.id,
            payload.amount,
            payload.currency,
            payload.providerRef ?? payload.eventId,
          );
          return {
            kind: 'FAILED' as const,
            paymentStatus: PaymentStatus.FAILED,
          };
        }

        return {
          kind: 'IGNORED' as const,
          paymentStatus: order.payment_status,
        };
      }

      const inserted = await paymentsRepository.tryReservePaymentEvent(tx, {
        eventId: payload.eventId,
        orderId: order.id,
        eventType: payload.type,
        amount: payload.amount,
        status: PaymentEventStatus.IGNORED,
        signatureTimestamp: verified.timestamp,
        payloadHash,
        reason: 'UNSUPPORTED_EVENT_TYPE',
      });

      return {
        kind: inserted ? ('IGNORED' as const) : ('DUPLICATE_EVENT' as const),
        paymentStatus: order.payment_status,
      };
    });

    if (outcome.kind === 'ORDER_NOT_FOUND') {
      throw new NotFoundError('Order not found for payment webhook', 'ORDER_NOT_FOUND');
    }

    if (outcome.kind === 'AMOUNT_MISMATCH') {
      const insertedAudit = await paymentsRepository.recordAuditEventOutsideTx({
        eventId: payload.eventId,
        orderId: payload.orderId,
        eventType: payload.type,
        amount: payload.amount,
        status: PaymentEventStatus.REJECTED,
        signatureTimestamp: verified.timestamp,
        payloadHash,
        reason: `AMOUNT_MISMATCH: expected=${outcome.expected}, received=${outcome.received}`,
      });
      if (!insertedAudit) {
        throw new ConflictError('Duplicate rejected payment event', 'DUPLICATE_PAYMENT_EVENT');
      }
      throw new UnprocessableError(
        `Payment amount ${outcome.received} does not match order total ${outcome.expected}`,
        'PAYMENT_AMOUNT_MISMATCH',
      );
    }

    if (outcome.kind === 'DUPLICATE_EVENT') {
      return {
        received: true,
        duplicate: true,
        eventId: payload.eventId,
        orderId: payload.orderId,
        paymentStatus: outcome.paymentStatus,
      };
    }

    if (outcome.kind === 'ALREADY_PAID') {
      return {
        received: true,
        alreadyPaid: true,
        eventId: payload.eventId,
        orderId: payload.orderId,
        paymentStatus: outcome.paymentStatus,
      };
    }

    return {
      received: true,
      eventId: payload.eventId,
      orderId: payload.orderId,
      paymentStatus: outcome.paymentStatus,
    };
  }
}

export const paymentsService = new PaymentsService();
