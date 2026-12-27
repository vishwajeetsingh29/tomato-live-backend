import { Router } from 'express';
import { authenticate } from '../../middleware/auth';
import { validateBody } from '../../middleware/validate';
import { supportController } from './support.controller';
import { supportAskSchema } from './support.validator';

export const supportRouter = Router();

supportRouter.post('/ask', authenticate, validateBody(supportAskSchema), (req, res) =>
  supportController.ask(req, res),
);
