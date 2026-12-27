import { Router } from 'express';
import { Role } from '@prisma/client';
import { authenticate, authorize } from '../../middleware/auth';
import { validateBody } from '../../middleware/validate';
import { adminController } from './admin.controller';
import { evalActorsSchema } from './admin.validator';

export const adminRouter = Router();
export const evalRouter = Router();

adminRouter.get('/metrics', authenticate, authorize(Role.ADMIN), (req, res) =>
  adminController.metrics(req, res),
);

evalRouter.post('/actors', validateBody(evalActorsSchema), (req, res) =>
  adminController.seedEvalActors(req, res),
);

evalRouter.delete('/actors/:batchId', (req, res) =>
  adminController.cleanupEvalBatch(req, res),
);
