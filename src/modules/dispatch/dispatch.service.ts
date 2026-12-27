import { OrderStatus, PaymentStatus } from '@prisma/client';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { enqueueOfferExpiry } from '../../queues/dispatch.queue';
import { notifyOutboxCreated } from '../../queues/outbox-notifier';
import { publishOrderEvent } from '../../realtime/events';
import { ConflictError, ForbiddenError, NotFoundError } from '../../utils/errors';
import {
  addActiveOrderForRider,
  findNearestOnlineRiders,
} from '../riders/riders.geo';
import { dispatchRepository } from './dispatch.repository';

export class DispatchService {
  async dispatchOrder(orderId: string, attemptNumber = 1) {
    const order = await dispatchRepository.getOrderForDispatch(orderId);
    if (!order) {
      return null;
    }
    if (
      order.paymentStatus !== PaymentStatus.PAID ||
      order.riderId !== null ||
      (order.status !== OrderStatus.ACCEPTED && order.status !== OrderStatus.READY)
    ) {
      return null;
    }

    const nearestRiders = await findNearestOnlineRiders({
      lat: order.restaurant.lat,
      lng: order.restaurant.lng,
      radiusKm: env.DISPATCH_RADIUS_KM,
      count: env.DISPATCH_MAX_CANDIDATES,
    });
    if (nearestRiders.length === 0) {
      logger.info('No online riders within dispatch radius', {
        orderId,
        radiusKm: env.DISPATCH_RADIUS_KM,
      });
      return null;
    }

    const alreadyOffered = await dispatchRepository.getAlreadyOfferedRiderIds(orderId);
    const eligibleCandidates = nearestRiders.filter((c) => !alreadyOffered.has(c.riderId));
    if (eligibleCandidates.length === 0) {
      logger.info('No remaining eligible riders for order', { orderId, attemptNumber });
      return null;
    }

    const created = await dispatchRepository.createOfferForFirstEligibleCandidate({
      orderId,
      attemptNumber,
      candidates: eligibleCandidates,
      offerTimeoutMs: env.OFFER_TIMEOUT_MS,
      maxAttempts: env.DISPATCH_MAX_ATTEMPTS,
    });

    if (created) {
      await enqueueOfferExpiry(
        {
          offerId: created.offerId,
          orderId: created.orderId,
          riderId: created.riderId,
        },
        env.OFFER_TIMEOUT_MS,
      );
      logger.info('Dispatch offer created', {
        offerId: created.offerId,
        orderId: created.orderId,
        riderId: created.riderId,
        attemptNumber,
      });
    }

    return created;
  }

  async getRiderOffers(riderId: string) {
    const rows = await dispatchRepository.listActiveOffersForRider(riderId);
    return {
      offers: rows.map((row) => ({
        offer_id: row.id,
        order_id: row.orderId,
      })),
    };
  }

  async acceptOffer(riderId: string, offerId: string) {
    const outcome = await dispatchRepository.acceptOfferInTx(
      riderId,
      offerId,
      env.DISPATCH_MAX_ATTEMPTS,
    );

    switch (outcome.kind) {
      case 'NOT_FOUND':
        throw new NotFoundError('Dispatch offer not found', 'OFFER_NOT_FOUND');
      case 'FORBIDDEN':
        throw new ForbiddenError('You do not own this dispatch offer', 'FORBIDDEN');
      case 'EXPIRED':
        if (outcome.outboxEventId) {
          await notifyOutboxCreated(outcome.outboxEventId);
        }
        throw new ConflictError('Dispatch offer has expired', 'OFFER_EXPIRED');
      case 'ALREADY_PROCESSED':
        throw new ConflictError(
          `Dispatch offer is already ${outcome.status}`,
          'OFFER_NOT_PENDING',
        );
      case 'ORDER_UNAVAILABLE':
        throw new ConflictError('Order is no longer available for assignment', 'ORDER_UNAVAILABLE');
      case 'ACCEPTED': {
        await addActiveOrderForRider(outcome.riderId, outcome.orderId);
        await publishOrderEvent({
          type: 'RIDER_ASSIGNED',
          orderId: outcome.orderId,
          riderId: outcome.riderId,
          timestamp: new Date().toISOString(),
        });
        return {
          offer_id: outcome.offerId,
          order_id: outcome.orderId,
          rider_id: outcome.riderId,
          status: 'ACCEPTED',
        };
      }
    }
  }

  async handleOfferExpiry(offerId: string): Promise<void> {
    const outcome = await dispatchRepository.expireOfferInTx(
      offerId,
      env.DISPATCH_MAX_ATTEMPTS,
    );
    if (outcome.kind === 'EXPIRED' && outcome.outboxEventId) {
      await notifyOutboxCreated(outcome.outboxEventId);
    }
  }
}

export const dispatchService = new DispatchService();
