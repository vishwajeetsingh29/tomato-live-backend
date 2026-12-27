import { Router } from 'express';
import { z } from 'zod';
import { Role } from '@prisma/client';
import { authenticate, authorize, requireActorOwnership } from '../../middleware/auth';
import { validateBody, validateParams } from '../../middleware/validate';
import { idParamSchema, uuidSchema } from '../../validators/common';
import { dispatchController } from '../dispatch/dispatch.controller';
import { ridersController } from './riders.controller';
import { riderLocationSchema } from './riders.validator';

const riderOfferParamSchema = z.object({
  id: uuidSchema,
  offerId: uuidSchema,
});

export const ridersRouter = Router();

ridersRouter.use(authenticate);

ridersRouter.post(
  '/:id/location',
  authorize(Role.RIDER, Role.ADMIN),
  validateParams(idParamSchema),
  requireActorOwnership('id'),
  validateBody(riderLocationSchema),
  (req, res) => ridersController.updateLocation(req, res),
);

ridersRouter.get(
  '/:id/status',
  authorize(Role.RIDER, Role.ADMIN),
  validateParams(idParamSchema),
  requireActorOwnership('id'),
  (req, res) => ridersController.getStatus(req, res),
);

ridersRouter.get(
  '/:id/offers',
  authorize(Role.RIDER, Role.ADMIN),
  validateParams(idParamSchema),
  requireActorOwnership('id'),
  (req, res) => dispatchController.listOffers(req, res),
);

ridersRouter.post(
  '/:id/offers/:offerId/accept',
  authorize(Role.RIDER, Role.ADMIN),
  validateParams(riderOfferParamSchema),
  requireActorOwnership('id'),
  (req, res) => dispatchController.acceptOffer(req, res),
);
