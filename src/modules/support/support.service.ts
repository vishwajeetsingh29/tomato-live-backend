import { OrderStatus, Role } from '@prisma/client';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import type { AuthUser } from '../../middleware/auth';
import { ForbiddenError, NotFoundError } from '../../utils/errors';
import {
  classifyOrderDelay,
  getDispatchContextTool,
  getOrderContextTool,
  getTrackingContextTool,
  type DelayClassification,
  type DispatchContextData,
  type OrderContextData,
} from './support.tools';
import type { TrackingSnapshot } from '../tracking/tracking.service';
import type { SupportAskInput } from './support.validator';

export interface SupportResponse {
  orderId: string;
  question: string;
  answer: string;
  source: 'llm' | 'fallback';
  delayClassification: DelayClassification;
  facts: {
    status: OrderStatus;
    paymentStatus: string;
    restaurantName: string;
    riderId: string | null;
    riderLocation: TrackingSnapshot['riderLocation'];
    distanceKm: number | null;
    etaSeconds: number | null;
    estimatedArrivalAt: string | null;
    dispatch: DispatchContextData;
  };
}

function buildDeterministicFallbackAnswer(params: {
  question: string;
  order: OrderContextData;
  dispatch: DispatchContextData;
  tracking: TrackingSnapshot | null;
  delay: DelayClassification;
}): string {
  const { question, order, tracking, delay } = params;
  const q = question.toLowerCase();
  const etaMinutes = tracking ? Math.max(0, Math.ceil(tracking.etaSeconds / 60)) : null;

  const locationPart = tracking?.riderLocation
    ? `Rider is currently at (${tracking.riderLocation.lat.toFixed(4)}, ${tracking.riderLocation.lng.toFixed(4)}) (${tracking.riderLocation.online ? 'online' : 'offline'}), ${tracking.distanceKm} km away.`
    : order.riderId
      ? 'A rider is assigned, but live GPS coordinates are not currently available.'
      : `No rider is assigned yet; order is at ${order.restaurantName}.`;

  const etaPart =
    order.status === OrderStatus.DELIVERED
      ? 'Your order has already been delivered.'
      : order.status === OrderStatus.CANCELLED
        ? `Your order was cancelled${order.cancellationReason ? ` (${order.cancellationReason})` : ''}.`
        : tracking
          ? `Estimated arrival is in ~${etaMinutes} minute(s) (${tracking.etaSeconds} seconds, around ${tracking.estimatedArrivalAt}).`
          : 'Estimated arrival time is not available yet.';

  if (q.includes('late') || q.includes('delay') || q.includes('why')) {
    const reasonText = delay.reasons.join('; ');
    return `Order ${order.orderId} is currently ${order.status} (delay classification: ${delay.category}). ${reasonText}. ${etaPart}`;
  }

  if (q.includes('when') || q.includes('arrive') || q.includes('eta') || q.includes('time')) {
    return `Order ${order.orderId} is ${order.status}. ${etaPart} ${locationPart}`;
  }

  // Default / "Where is my order?"
  return `Order ${order.orderId} from ${order.restaurantName} is currently ${order.status} (payment: ${order.paymentStatus}). ${locationPart} ${etaPart}`;
}

async function queryExternalLlm(groundedFacts: Record<string, unknown>, question: string): Promise<string | null> {
  if (!env.LLM_API_KEY) {
    return null;
  }

  const systemPrompt =
    'You are Tomato Live support. Answer the customer question strictly and concisely using ONLY the JSON facts provided. Never invent or guess order status, rider coordinates, ETA, or delay causes. If a field is null, state that it is unavailable.';
  const userContent = `Customer question: ${question}\n\nVerified backend facts JSON:\n${JSON.stringify(groundedFacts)}`;

  const signal = AbortSignal.timeout(env.LLM_TIMEOUT_MS);

  if (env.LLM_PROVIDER === 'gemini') {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(env.LLM_MODEL)}:generateContent?key=${encodeURIComponent(env.LLM_API_KEY)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [{ text: `${systemPrompt}\n\n${userContent}` }],
          },
        ],
        generationConfig: { temperature: 0 },
      }),
    });
    if (!res.ok) {
      throw new Error(`Gemini API responded with status ${res.status}`);
    }
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    return data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || null;
  }

  const res = await fetch(env.LLM_API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${env.LLM_API_KEY}`,
    },
    signal,
    body: JSON.stringify({
      model: env.LLM_MODEL,
      temperature: 0,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent },
      ],
    }),
  });

  if (!res.ok) {
    throw new Error(`LLM API responded with status ${res.status}`);
  }

  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return data.choices?.[0]?.message?.content?.trim() || null;
}

export class SupportService {
  async ask(user: AuthUser, input: SupportAskInput): Promise<SupportResponse> {
    const order = await getOrderContextTool(input.orderId);
    if (!order) {
      throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
    }

    const isOwner =
      user.role === Role.ADMIN ||
      (user.role === Role.CUSTOMER && order.customerId === user.actorId) ||
      (user.role === Role.RESTAURANT && order.restaurantId === user.actorId) ||
      (user.role === Role.RIDER && order.riderId === user.actorId);

    if (!isOwner) {
      throw new ForbiddenError('You do not have access to this order', 'FORBIDDEN');
    }

    const [dispatch, tracking] = await Promise.all([
      getDispatchContextTool(order.orderId),
      getTrackingContextTool(order.orderId),
    ]);

    const delayClassification = classifyOrderDelay({ order, dispatch, tracking });

    const groundedPayload = {
      order,
      dispatch,
      tracking,
      delayClassification,
    };

    let answer: string | null = null;
    let source: 'llm' | 'fallback' = 'fallback';

    if (env.LLM_API_KEY) {
      try {
        answer = await queryExternalLlm(groundedPayload, input.question);
        if (answer) {
          source = 'llm';
        }
      } catch (err) {
        logger.warn('External LLM unavailable, using deterministic support fallback', {
          orderId: order.orderId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (!answer) {
      source = 'fallback';
      answer = buildDeterministicFallbackAnswer({
        question: input.question,
        order,
        dispatch,
        tracking,
        delay: delayClassification,
      });
    }

    return {
      orderId: order.orderId,
      question: input.question,
      answer,
      source,
      delayClassification,
      facts: {
        status: order.status,
        paymentStatus: order.paymentStatus,
        restaurantName: order.restaurantName,
        riderId: order.riderId,
        riderLocation: tracking?.riderLocation ?? null,
        distanceKm: tracking?.distanceKm ?? null,
        etaSeconds: tracking?.etaSeconds ?? null,
        estimatedArrivalAt: tracking?.estimatedArrivalAt ?? null,
        dispatch,
      },
    };
  }
}

export const supportService = new SupportService();
