import express, { type Express } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { openApiSpec } from './config/openapi';
import { adminRouter, evalRouter } from './modules/admin/admin.routes';
import { authRouter } from './modules/auth/auth.routes';
import { customersRouter } from './modules/customers/customers.routes';
import { ordersRouter } from './modules/orders/orders.routes';
import { paymentsRouter } from './modules/payments/payments.routes';
import { restaurantsRouter } from './modules/restaurants/restaurants.routes';
import { ridersRouter } from './modules/riders/riders.routes';
import { supportRouter } from './modules/support/support.routes';
import { errorHandler } from './middleware/error-handler';
import { initializeOutboxPublisher } from './queues/dispatch.queue';
import { NotFoundError } from './utils/errors';

export function createApp(): Express {
  initializeOutboxPublisher();
  const app = express();

  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(cors());

  // Mount raw-body webhook route BEFORE express.json() so HMAC verifies untouched bytes.
  app.use('/api/payments', paymentsRouter);

  app.use(express.json({ limit: '1mb' }));

  app.get('/', (req, res) => {
    if (req.headers.accept?.includes('text/html')) {
      res.redirect(302, '/api/docs');
      return;
    }
    res.status(200).json({
      status: 'ok',
      service: 'tomato-live-api',
      health: '/health',
      docs: '/api/docs',
      openapi: '/api/docs.json',
    });
  });

  app.get('/health', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'tomato-live-api',
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/docs.json', (_req, res) => {
    res.status(200).json(openApiSpec);
  });
  app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  app.use('/api/auth', authRouter);
  app.use('/api/customers', customersRouter);
  app.use('/api/restaurants', restaurantsRouter);
  app.use('/api/riders', ridersRouter);
  app.use('/api/orders', ordersRouter);
  app.use('/api/support', supportRouter);
  app.use('/api/admin', adminRouter);
  app.use('/api/eval', evalRouter);

  app.use((_req, _res, next) => {
    next(new NotFoundError('Route not found', 'ROUTE_NOT_FOUND'));
  });

  app.use(errorHandler);

  return app;
}
