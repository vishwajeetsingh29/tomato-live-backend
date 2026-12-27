import { Router } from 'express';
import { authenticate } from '../../middleware/auth';
import { validateBody } from '../../middleware/validate';
import { authController } from './auth.controller';
import { loginSchema, registerSchema } from './auth.validator';

export const authRouter = Router();

authRouter.post('/register', validateBody(registerSchema), (req, res) =>
  authController.register(req, res),
);

authRouter.post('/login', validateBody(loginSchema), (req, res) =>
  authController.login(req, res),
);

authRouter.get('/me', authenticate, (req, res) => authController.me(req, res));
