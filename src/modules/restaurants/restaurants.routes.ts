import { Router } from 'express';
import { Role } from '@prisma/client';
import { authenticate, authorize, requireActorOwnership } from '../../middleware/auth';
import { validateBody, validateParams } from '../../middleware/validate';
import { idParamSchema } from '../../validators/common';
import { restaurantsController } from './restaurants.controller';
import { createMenuItemSchema } from './restaurants.validator';

export const restaurantsRouter = Router();

restaurantsRouter.get('/', (req, res) => restaurantsController.list(req, res));

restaurantsRouter.get('/:id/menu', validateParams(idParamSchema), (req, res) =>
  restaurantsController.getMenu(req, res),
);

restaurantsRouter.post(
  '/:id/menu',
  authenticate,
  authorize(Role.RESTAURANT, Role.ADMIN),
  validateParams(idParamSchema),
  requireActorOwnership('id'),
  validateBody(createMenuItemSchema),
  (req, res) => restaurantsController.addMenuItem(req, res),
);
