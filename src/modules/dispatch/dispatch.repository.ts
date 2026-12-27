import {
  OfferStatus,
  OrderStatus,
  OutboxStatus,
  PaymentStatus,
  type Prisma,
} from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { NearestRiderCandidate } from '../riders/riders.geo';

interface LockedDispatchOrderRow {
  id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  rider_id: string | null;
  restaurant_id: string;
}

interface LockedDispatchRiderRow {
  id: string;
  capacity: number;
  reserved_load: number;
  is_online: boolean;
}

interface LockedOfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  status: OfferStatus;
  attempt_number: number;
  expires_at: Date;
}

export interface CreatedOfferResult {
  offerId: string;
  orderId: string;
  riderId: string;
  expiresAt: Date;
}

export type AcceptOfferOutcome =
  | { kind: 'NOT_FOUND' }
  | { kind: 'FORBIDDEN' }
  | { kind: 'ALREADY_PROCESSED'; status: OfferStatus }
  | { kind: 'EXPIRED'; outboxEventId?: string }
  | { kind: 'ORDER_UNAVAILABLE' }
  | { kind: 'ACCEPTED'; offerId: string; orderId: string; riderId: string };

export type ExpireOfferOutcome =
  | { kind: 'NOT_FOUND' }
  | { kind: 'NOT_PENDING'; status: OfferStatus }
  | { kind: 'NOT_EXPIRED' }
  | { kind: 'EXPIRED'; outboxEventId?: string };

export class DispatchRepository {
  async getOrderForDispatch(orderId: string) {
    return prisma.order.findUnique({
      where: { id: orderId },
      include: {
        restaurant: {
          select: {
            id: true,
            lat: true,
            lng: true,
          },
        },
      },
    });
  }

  async getAlreadyOfferedRiderIds(orderId: string): Promise<Set<string>> {
    const rows = await prisma.dispatchOffer.findMany({
      where: { orderId },
      select: { riderId: true },
    });
    return new Set(rows.map((r) => r.riderId));
  }

  async listActiveOffersForRider(riderId: string) {
    return prisma.dispatchOffer.findMany({
      where: {
        riderId,
        status: OfferStatus.PENDING,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        orderId: true,
      },
    });
  }

  async createOfferForFirstEligibleCandidate(params: {
    orderId: string;
    attemptNumber: number;
    candidates: NearestRiderCandidate[];
    offerTimeoutMs: number;
    maxAttempts: number;
  }): Promise<CreatedOfferResult | null> {
    try {
      return await prisma.$transaction(async (tx) => {
        const orderRows = await tx.$queryRaw<LockedDispatchOrderRow[]>`
          SELECT id, status, payment_status, rider_id, restaurant_id
          FROM orders
          WHERE id = ${params.orderId}::uuid
          FOR UPDATE
        `;
        const order = orderRows[0];
        if (
          !order ||
          order.payment_status !== PaymentStatus.PAID ||
          order.rider_id !== null ||
          (order.status !== OrderStatus.ACCEPTED && order.status !== OrderStatus.READY)
        ) {
          return null;
        }

        const existingPending = await tx.dispatchOffer.findFirst({
          where: {
            orderId: order.id,
            status: OfferStatus.PENDING,
          },
        });
        if (existingPending) {
          if (existingPending.expiresAt > new Date()) {
            return null;
          }
          // Clean up stale expired offer if worker had not yet processed it
          await this.expireExistingOfferUnderOrderLock(
            tx,
            existingPending.id,
            existingPending.riderId,
          );
        }

        for (const candidate of params.candidates) {
          const riderRows = await tx.$queryRaw<LockedDispatchRiderRow[]>`
            SELECT id, capacity, reserved_load, is_online
            FROM riders
            WHERE id = ${candidate.riderId}::uuid
            FOR UPDATE
          `;
          const rider = riderRows[0];
          if (!rider) continue;
          if (rider.reserved_load >= rider.capacity) continue;

          // Cross-check real active orders + pending offers under rider lock
          const activeOrderCount = await tx.order.count({
            where: {
              riderId: rider.id,
              status: { in: [OrderStatus.ACCEPTED, OrderStatus.READY, OrderStatus.PICKED_UP] },
            },
          });
          const activeOfferCount = await tx.dispatchOffer.count({
            where: {
              riderId: rider.id,
              status: OfferStatus.PENDING,
              expiresAt: { gt: new Date() },
            },
          });
          if (activeOrderCount + activeOfferCount >= rider.capacity) {
            continue;
          }

          // Reserve rider capacity atomically
          await tx.$executeRaw`
            UPDATE riders
            SET reserved_load = reserved_load + 1,
                updated_at = NOW()
            WHERE id = ${rider.id}::uuid
          `;

          const expiresAt = new Date(Date.now() + params.offerTimeoutMs);
          const created = await tx.dispatchOffer.create({
            data: {
              orderId: order.id,
              riderId: rider.id,
              status: OfferStatus.PENDING,
              attemptNumber: params.attemptNumber,
              distanceKm: candidate.distanceKm,
              expiresAt,
            },
            select: {
              id: true,
              orderId: true,
              riderId: true,
              expiresAt: true,
            },
          });

          return {
            offerId: created.id,
            orderId: created.orderId,
            riderId: created.riderId,
            expiresAt: created.expiresAt,
          };
        }

        return null;
      });
    } catch (err) {
      // Unique constraint race (e.g., partial unique index on PENDING offer or (order_id, rider_id))
      if (
        err &&
        typeof err === 'object' &&
        'code' in err &&
        (err as { code?: string }).code === 'P2002'
      ) {
        return null;
      }
      throw err;
    }
  }

  private async expireExistingOfferUnderOrderLock(
    tx: Prisma.TransactionClient,
    offerId: string,
    riderId: string,
  ): Promise<void> {
    await tx.$executeRaw`SELECT id FROM riders WHERE id = ${riderId}::uuid FOR UPDATE`;
    const offerRows = await tx.$queryRaw<LockedOfferRow[]>`
      SELECT id, order_id, rider_id, status, attempt_number, expires_at
      FROM dispatch_offers
      WHERE id = ${offerId}::uuid
      FOR UPDATE
    `;
    const offer = offerRows[0];
    if (!offer || offer.status !== OfferStatus.PENDING) return;

    await tx.dispatchOffer.update({
      where: { id: offer.id },
      data: { status: OfferStatus.EXPIRED, respondedAt: new Date() },
    });
    await tx.$executeRaw`
      UPDATE riders
      SET reserved_load = GREATEST(0, reserved_load - 1),
          updated_at = NOW()
      WHERE id = ${riderId}::uuid
    `;
  }

  async acceptOfferInTx(
    riderId: string,
    offerId: string,
    maxAttempts: number,
  ): Promise<AcceptOfferOutcome> {
    const offerLookup = await prisma.dispatchOffer.findUnique({
      where: { id: offerId },
      select: { id: true, orderId: true, riderId: true },
    });
    if (!offerLookup) {
      return { kind: 'NOT_FOUND' };
    }
    if (offerLookup.riderId !== riderId) {
      return { kind: 'FORBIDDEN' };
    }

    return prisma.$transaction(async (tx) => {
      // Canonical lock order: orders -> riders -> dispatch_offers
      const orderRows = await tx.$queryRaw<LockedDispatchOrderRow[]>`
        SELECT id, status, payment_status, rider_id, restaurant_id
        FROM orders
        WHERE id = ${offerLookup.orderId}::uuid
        FOR UPDATE
      `;
      const riderRows = await tx.$queryRaw<LockedDispatchRiderRow[]>`
        SELECT id, capacity, reserved_load, is_online
        FROM riders
        WHERE id = ${offerLookup.riderId}::uuid
        FOR UPDATE
      `;
      const offerRows = await tx.$queryRaw<LockedOfferRow[]>`
        SELECT id, order_id, rider_id, status, attempt_number, expires_at
        FROM dispatch_offers
        WHERE id = ${offerId}::uuid
        FOR UPDATE
      `;

      const order = orderRows[0];
      const rider = riderRows[0];
      const offer = offerRows[0];
      if (!order || !rider || !offer) {
        return { kind: 'NOT_FOUND' };
      }

      if (offer.status === OfferStatus.EXPIRED) {
        return { kind: 'EXPIRED' };
      }
      if (offer.status !== OfferStatus.PENDING) {
        return { kind: 'ALREADY_PROCESSED', status: offer.status };
      }

      const dbNowRows = await tx.$queryRaw<Array<{ now: Date }>>`SELECT NOW() AS now`;
      const dbNow = dbNowRows[0]?.now ?? new Date();

      if (dbNow >= offer.expires_at) {
        await tx.dispatchOffer.update({
          where: { id: offer.id },
          data: { status: OfferStatus.EXPIRED, respondedAt: dbNow },
        });
        await tx.$executeRaw`
          UPDATE riders
          SET reserved_load = GREATEST(0, reserved_load - 1),
              updated_at = NOW()
          WHERE id = ${rider.id}::uuid
        `;

        let outboxEventId: string | undefined;
        if (
          order.rider_id === null &&
          order.payment_status === PaymentStatus.PAID &&
          (order.status === OrderStatus.ACCEPTED || order.status === OrderStatus.READY) &&
          offer.attempt_number < maxAttempts
        ) {
          const ev = await tx.outboxEvent.create({
            data: {
              aggregateType: 'ORDER',
              aggregateId: order.id,
              eventType: 'DISPATCH_ORDER',
              payload: {
                orderId: order.id,
                attemptNumber: offer.attempt_number + 1,
              },
              status: OutboxStatus.PENDING,
            },
            select: { id: true },
          });
          outboxEventId = ev.id;
        }
        return { kind: 'EXPIRED', outboxEventId };
      }

      if (
        order.rider_id !== null ||
        order.payment_status !== PaymentStatus.PAID ||
        (order.status !== OrderStatus.ACCEPTED && order.status !== OrderStatus.READY)
      ) {
        await tx.dispatchOffer.update({
          where: { id: offer.id },
          data: { status: OfferStatus.CANCELLED, respondedAt: dbNow },
        });
        await tx.$executeRaw`
          UPDATE riders
          SET reserved_load = GREATEST(0, reserved_load - 1),
              updated_at = NOW()
          WHERE id = ${rider.id}::uuid
        `;
        return { kind: 'ORDER_UNAVAILABLE' };
      }

      await tx.dispatchOffer.update({
        where: { id: offer.id },
        data: { status: OfferStatus.ACCEPTED, respondedAt: dbNow },
      });

      await tx.order.update({
        where: { id: order.id },
        data: { riderId: rider.id },
      });

      return {
        kind: 'ACCEPTED',
        offerId: offer.id,
        orderId: order.id,
        riderId: rider.id,
      };
    });
  }

  async expireOfferInTx(offerId: string, maxAttempts: number): Promise<ExpireOfferOutcome> {
    const offerLookup = await prisma.dispatchOffer.findUnique({
      where: { id: offerId },
      select: { id: true, orderId: true, riderId: true },
    });
    if (!offerLookup) {
      return { kind: 'NOT_FOUND' };
    }

    return prisma.$transaction(async (tx) => {
      // Canonical lock order: orders -> riders -> dispatch_offers
      const orderRows = await tx.$queryRaw<LockedDispatchOrderRow[]>`
        SELECT id, status, payment_status, rider_id, restaurant_id
        FROM orders
        WHERE id = ${offerLookup.orderId}::uuid
        FOR UPDATE
      `;
      await tx.$executeRaw`
        SELECT id FROM riders WHERE id = ${offerLookup.riderId}::uuid FOR UPDATE
      `;
      const offerRows = await tx.$queryRaw<LockedOfferRow[]>`
        SELECT id, order_id, rider_id, status, attempt_number, expires_at
        FROM dispatch_offers
        WHERE id = ${offerId}::uuid
        FOR UPDATE
      `;

      const order = orderRows[0];
      const offer = offerRows[0];
      if (!order || !offer) {
        return { kind: 'NOT_FOUND' };
      }
      if (offer.status !== OfferStatus.PENDING) {
        return { kind: 'NOT_PENDING', status: offer.status };
      }

      const dbNowRows = await tx.$queryRaw<Array<{ now: Date }>>`SELECT NOW() AS now`;
      const dbNow = dbNowRows[0]?.now ?? new Date();
      if (dbNow < offer.expires_at) {
        return { kind: 'NOT_EXPIRED' };
      }

      await tx.dispatchOffer.update({
        where: { id: offer.id },
        data: { status: OfferStatus.EXPIRED, respondedAt: dbNow },
      });

      await tx.$executeRaw`
        UPDATE riders
        SET reserved_load = GREATEST(0, reserved_load - 1),
            updated_at = NOW()
        WHERE id = ${offer.rider_id}::uuid
      `;

      let outboxEventId: string | undefined;
      if (
        order.rider_id === null &&
        order.payment_status === PaymentStatus.PAID &&
        (order.status === OrderStatus.ACCEPTED || order.status === OrderStatus.READY) &&
        offer.attempt_number < maxAttempts
      ) {
        const ev = await tx.outboxEvent.create({
          data: {
            aggregateType: 'ORDER',
            aggregateId: order.id,
            eventType: 'DISPATCH_ORDER',
            payload: {
              orderId: order.id,
              attemptNumber: offer.attempt_number + 1,
            },
            status: OutboxStatus.PENDING,
          },
          select: { id: true },
        });
        outboxEventId = ev.id;
      }

      return { kind: 'EXPIRED', outboxEventId };
    });
  }
}

export const dispatchRepository = new DispatchRepository();
