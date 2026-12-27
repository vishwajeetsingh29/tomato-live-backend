export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live Backend API',
    version: '1.0.0',
    description:
      'Resource-constrained food delivery backend with JWT/RBAC, order state machine, idempotency, raw HMAC payment webhooks, Redis GEO rider tracking, BullMQ asynchronous dispatch, SSE live tracking, and DB-grounded AI support.',
  },
  servers: [
    {
      url: '/',
      description: 'Current server host',
    },
    {
      url: 'http://localhost:3000',
      description: 'Local / Docker Compose API',
    },
  ],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              details: {},
            },
            required: ['code', 'message'],
          },
        },
      },
      OrderSummary: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          status: {
            type: 'string',
            enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
          },
          total: { type: 'integer', description: 'Total in minor currency units (paise/cents)' },
          paymentStatus: {
            type: 'string',
            enum: ['PENDING', 'PAID', 'FAILED', 'REFUNDED'],
          },
          subtotal: { type: 'integer' },
          deliveryFee: { type: 'integer' },
          tax: { type: 'integer' },
          customerId: { type: 'string', format: 'uuid' },
          restaurantId: { type: 'string', format: 'uuid' },
          riderId: { type: 'string', format: 'uuid', nullable: true },
        },
        required: ['id', 'status', 'total'],
      },
    },
  },
  paths: {
    '/health': {
      get: {
        tags: ['System'],
        summary: 'Health check',
        responses: { '200': { description: 'Service is healthy' } },
      },
    },
    '/api/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Register customer, restaurant, rider, or admin',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password', 'name'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 8 },
                  name: { type: 'string' },
                  role: { type: 'string', enum: ['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'] },
                  lat: { type: 'number' },
                  lng: { type: 'number' },
                  capacity: { type: 'integer' },
                },
              },
            },
          },
        },
        responses: {
          '201': { description: 'Registered with JWT token' },
          '409': { description: 'Email already exists' },
        },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Authenticate and obtain JWT',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Authenticated' },
          '401': { description: 'Invalid credentials' },
        },
      },
    },
    '/api/auth/me': {
      get: {
        tags: ['Auth'],
        security: [{ bearerAuth: [] }],
        summary: 'Get authenticated user profile',
        responses: { '200': { description: 'Current user' }, '401': { description: 'Unauthorized' } },
      },
    },
    '/api/restaurants': {
      get: {
        tags: ['Restaurants'],
        summary: 'List restaurants (paginated)',
        responses: { '200': { description: 'List of restaurants' } },
      },
    },
    '/api/restaurants/{id}/menu': {
      get: {
        tags: ['Restaurants'],
        summary: 'Get restaurant menu items',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: { '200': { description: 'Menu items' } },
      },
      post: {
        tags: ['Restaurants'],
        security: [{ bearerAuth: [] }],
        summary: 'Add menu item (owning restaurant or admin)',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: { '201': { description: 'Created menu item' } },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        security: [{ bearerAuth: [] }],
        summary: 'Create an order (requires Idempotency-Key)',
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            schema: { type: 'string' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurantId', 'items', 'deliveryLat', 'deliveryLng', 'deliveryAddress'],
                properties: {
                  restaurantId: { type: 'string', format: 'uuid' },
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['menuItemId', 'quantity'],
                      properties: {
                        menuItemId: { type: 'string', format: 'uuid' },
                        quantity: { type: 'integer', minimum: 1 },
                      },
                    },
                  },
                  deliveryLat: { type: 'number' },
                  deliveryLng: { type: 'number' },
                  deliveryAddress: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '201': {
            description: 'Order created',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/OrderSummary' } } },
          },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        security: [{ bearerAuth: [] }],
        summary: 'Fetch order details (ownership checked)',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          '200': {
            description: 'Order details',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/OrderSummary' } } },
          },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        security: [{ bearerAuth: [] }],
        summary: 'Transition order state (requires Idempotency-Key)',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' } },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: {
                    type: 'string',
                    enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                  },
                  reason: { type: 'string' },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Order transitioned' } },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Tracking'],
        security: [{ bearerAuth: [] }],
        summary: 'Stream live order tracking & ETA via Server-Sent Events (SSE)',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          '200': {
            description: 'text/event-stream SSE feed',
            content: { 'text/event-stream': { schema: { type: 'string' } } },
          },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        security: [{ bearerAuth: [] }],
        summary: 'Ingest 5-second rider GPS ping into Redis GEO',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lat', 'lng'],
                properties: {
                  lat: { type: 'number' },
                  lng: { type: 'number' },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Location ingested' } },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Dispatch'],
        security: [{ bearerAuth: [] }],
        summary: 'List active pending dispatch offers for rider',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          '200': {
            description: 'Active offers',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    offers: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          offer_id: { type: 'string', format: 'uuid' },
                          order_id: { type: 'string', format: 'uuid' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Dispatch'],
        security: [{ bearerAuth: [] }],
        summary: 'Accept a dispatch offer before expiration',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: {
          '200': { description: 'Offer accepted and order assigned' },
          '409': { description: 'Offer expired or already processed' },
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Receive signed payment webhook (raw HMAC-SHA256 over t.<raw_body>)',
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            schema: { type: 'string', example: 't=1700000000,v1=<hex>' },
          },
        ],
        responses: {
          '200': { description: 'Webhook verified and processed (or idempotent duplicate)' },
          '401': { description: 'Invalid or expired signature' },
          '422': { description: 'Payment amount mismatch' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['Support'],
        security: [{ bearerAuth: [] }],
        summary: 'Ask DB-grounded AI support about order status, ETA, or delay reason',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['orderId', 'question'],
                properties: {
                  orderId: { type: 'string', format: 'uuid' },
                  question: { type: 'string' },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Grounded support response with delay classification' } },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Evaluation'],
        summary: 'Seed test riders, restaurants, and customers with JWTs (env-flag gated)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['near'],
                properties: {
                  riders: { type: 'integer', default: 100 },
                  restaurants: { type: 'integer', default: 10 },
                  customers: { type: 'integer', default: 200 },
                  near: {
                    type: 'object',
                    properties: { lat: { type: 'number' }, lng: { type: 'number' } },
                  },
                  rider_capacity: { type: 'integer', default: 2 },
                },
              },
            },
          },
        },
        responses: { '201': { description: 'Seeded actors and JWT tokens' } },
      },
    },
  },
} as const;
