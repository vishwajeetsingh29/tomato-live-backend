import express, { Router } from 'express';
import { paymentsController } from './payments.controller';

export const paymentsRouter = Router();

paymentsRouter.post(
  '/webhook',
  express.raw({ type: '*/*', limit: '256kb' }),
  (req, res) => paymentsController.webhook(req, res),
);
