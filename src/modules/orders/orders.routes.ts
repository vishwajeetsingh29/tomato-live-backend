import { Router } from 'express';
import { Role } from '@prisma/client';
import { authenticate, authorize } from '../../middleware/auth';
import { withIdempotency } from '../../middleware/idempotency';
import { validateBody, validateParams } from '../../middleware/validate';
import { idParamSchema } from '../../validators/common';
import { trackingController } from '../tracking/tracking.controller';
import { ordersController } from './orders.controller';
import { createOrderSchema, updateOrderStatusSchema } from './orders.validator';

export const ordersRouter = Router();

ordersRouter.use(authenticate);

ordersRouter.post(
  '/',
  authorize(Role.CUSTOMER, Role.ADMIN),
  validateBody(createOrderSchema),
  withIdempotency((req) => ordersController.createOrder(req)),
);

ordersRouter.post(
  '/:id/status',
  validateParams(idParamSchema),
  validateBody(updateOrderStatusSchema),
  withIdempotency((req) => ordersController.updateStatus(req)),
);

ordersRouter.get('/:id/track', validateParams(idParamSchema), (req, res) =>
  trackingController.streamOrderTracking(req, res),
);

ordersRouter.get('/:id', validateParams(idParamSchema), (req, res) =>
  ordersController.getOrder(req, res),
);
