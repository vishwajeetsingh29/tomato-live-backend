import { z } from 'zod';
import { uuidSchema } from '../../validators/common';

export const supportAskSchema = z
  .object({
    orderId: uuidSchema.optional(),
    order_id: uuidSchema.optional(),
    question: z.string().trim().min(1, 'Question is required').max(500),
  })
  .superRefine((val, ctx) => {
    if (!val.orderId && !val.order_id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'orderId (or order_id) is required',
        path: ['orderId'],
      });
    }
  })
  .transform((val) => ({
    orderId: (val.orderId ?? val.order_id)!,
    question: val.question,
  }));

export type SupportAskInput = z.infer<typeof supportAskSchema>;
