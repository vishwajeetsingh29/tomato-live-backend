import { PaymentEventStatus, PaymentStatus, type Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';

export interface LockedOrderPaymentRow {
  id: string;
  status: string;
  payment_status: PaymentStatus;
  total: number;
}

export class PaymentsRepository {
  async findEventByEventId(eventId: string) {
    return prisma.paymentEvent.findUnique({ where: { eventId } });
  }

  async lockOrderForUpdate(
    tx: Prisma.TransactionClient,
    orderId: string,
  ): Promise<LockedOrderPaymentRow | null> {
    const rows = await tx.$queryRaw<LockedOrderPaymentRow[]>`
      SELECT id, status, payment_status, total
      FROM orders
      WHERE id = ${orderId}::uuid
      FOR UPDATE
    `;
    return rows[0] ?? null;
  }

  async tryReservePaymentEvent(
    tx: Prisma.TransactionClient,
    params: {
      eventId: string;
      orderId: string | null;
      eventType: string;
      amount: number;
      status: PaymentEventStatus;
      signatureTimestamp: number;
      payloadHash: string;
      reason?: string;
    },
  ): Promise<boolean> {
    const inserted = await tx.$queryRaw<Array<{ id: string }>>`
      INSERT INTO payment_events (
        id,
        event_id,
        order_id,
        event_type,
        amount,
        status,
        signature_timestamp,
        payload_hash,
        reason,
        created_at
      )
      VALUES (
        gen_random_uuid(),
        ${params.eventId},
        ${params.orderId}::uuid,
        ${params.eventType},
        ${params.amount},
        ${params.status}::"PaymentEventStatus",
        ${BigInt(params.signatureTimestamp)},
        ${params.payloadHash},
        ${params.reason ?? null},
        NOW()
      )
      ON CONFLICT (event_id) DO NOTHING
      RETURNING id
    `;
    return inserted.length > 0;
  }

  async recordAuditEventOutsideTx(params: {
    eventId: string;
    orderId: string | null;
    eventType: string;
    amount: number;
    status: PaymentEventStatus;
    signatureTimestamp: number;
    payloadHash: string;
    reason?: string;
  }): Promise<boolean> {
    const inserted = await prisma.$queryRaw<Array<{ id: string }>>`
      INSERT INTO payment_events (
        id,
        event_id,
        order_id,
        event_type,
        amount,
        status,
        signature_timestamp,
        payload_hash,
        reason,
        created_at
      )
      VALUES (
        gen_random_uuid(),
        ${params.eventId},
        ${params.orderId}::uuid,
        ${params.eventType},
        ${params.amount},
        ${params.status}::"PaymentEventStatus",
        ${BigInt(params.signatureTimestamp)},
        ${params.payloadHash},
        ${params.reason ?? null},
        NOW()
      )
      ON CONFLICT (event_id) DO NOTHING
      RETURNING id
    `;
    return inserted.length > 0;
  }

  async markOrderPaid(
    tx: Prisma.TransactionClient,
    orderId: string,
    amount: number,
    currency: string,
    providerRef?: string,
  ): Promise<void> {
    const now = new Date();
    await tx.order.update({
      where: { id: orderId },
      data: {
        paymentStatus: PaymentStatus.PAID,
        paidAt: now,
      },
    });
    await tx.payment.upsert({
      where: { orderId },
      update: {
        status: PaymentStatus.PAID,
        paidAt: now,
        providerRef,
      },
      create: {
        orderId,
        amount,
        currency,
        status: PaymentStatus.PAID,
        paidAt: now,
        providerRef,
      },
    });
  }

  async markOrderFailed(
    tx: Prisma.TransactionClient,
    orderId: string,
    amount: number,
    currency: string,
    providerRef?: string,
  ): Promise<void> {
    await tx.order.update({
      where: { id: orderId },
      data: {
        paymentStatus: PaymentStatus.FAILED,
      },
    });
    await tx.payment.upsert({
      where: { orderId },
      update: {
        status: PaymentStatus.FAILED,
        providerRef,
      },
      create: {
        orderId,
        amount,
        currency,
        status: PaymentStatus.FAILED,
        providerRef,
      },
    });
  }
}

export const paymentsRepository = new PaymentsRepository();
