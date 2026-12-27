import type { Request, Response } from 'express';
import { authService } from './auth.service';
import type { LoginInput, RegisterInput } from './auth.validator';

export class AuthController {
  async register(req: Request, res: Response): Promise<void> {
    const result = await authService.register(req.body as RegisterInput);
    res.status(201).json(result);
  }

  async login(req: Request, res: Response): Promise<void> {
    const result = await authService.login(req.body as LoginInput);
    res.status(200).json(result);
  }

  async me(req: Request, res: Response): Promise<void> {
    const user = await authService.getMe(req.user!.userId);
    res.status(200).json({ user });
  }
}

export const authController = new AuthController();
