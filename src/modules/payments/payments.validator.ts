import { z } from 'zod';
import { uuidSchema } from '../../validators/common';

const rawWebhookSchema = z.object({
  eventId: z.string().trim().min(1).optional(),
  event_id: z.string().trim().min(1).optional(),
  id: z.string().trim().min(1).optional(),
  type: z.string().trim().min(1).optional(),
  event_type: z.string().trim().min(1).optional(),
  orderId: uuidSchema.optional(),
  order_id: uuidSchema.optional(),
  amount: z.number().int().nonnegative(),
  currency: z.string().trim().min(1).max(10).optional().default('INR'),
  providerRef: z.string().trim().max(200).optional(),
  payment_intent_id: z.string().trim().max(200).optional(),
});

export interface NormalizedPaymentWebhook {
  eventId: string;
  type: string;
  orderId: string;
  amount: number;
  currency: string;
  providerRef?: string;
}

export const paymentWebhookSchema = rawWebhookSchema
  .superRefine((val, ctx) => {
    if (!val.eventId && !val.event_id && !val.id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'eventId (or event_id / id) is required',
        path: ['eventId'],
      });
    }
    if (!val.type && !val.event_type) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'type (or event_type) is required',
        path: ['type'],
      });
    }
    if (!val.orderId && !val.order_id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'orderId (or order_id) is required',
        path: ['orderId'],
      });
    }
  })
  .transform((val): NormalizedPaymentWebhook => ({
    eventId: (val.eventId ?? val.event_id ?? val.id)!,
    type: (val.type ?? val.event_type)!.toLowerCase(),
    orderId: (val.orderId ?? val.order_id)!,
    amount: val.amount,
    currency: val.currency,
    providerRef: val.providerRef ?? val.payment_intent_id,
  }));
