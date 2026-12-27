import { Router } from 'express';
import { Role } from '@prisma/client';
import { authenticate, authorize } from '../../middleware/auth';
import { customersController } from './customers.controller';

export const customersRouter = Router();

customersRouter.get('/me/orders', authenticate, authorize(Role.CUSTOMER), (req, res) =>
  customersController.getMyOrders(req, res),
);
