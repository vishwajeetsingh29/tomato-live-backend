import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  DATABASE_URL: z
    .string()
    .min(1)
    .default('postgresql://tomato:tomato@localhost:5432/tomato_live?schema=public'),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
  JWT_SECRET: z.string().min(8).default('dev-secret-change-in-production-32chars-min'),
  JWT_EXPIRES_IN: z.string().default('24h'),
  BCRYPT_ROUNDS: z.coerce.number().int().min(4).max(15).default(10),
  PAYMENT_WEBHOOK_SECRET: z.string().min(1).default('whsec_aiopen_r2_test'),
  PAYMENT_WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),
  DISPATCH_RADIUS_KM: z.coerce.number().positive().default(5),
  DISPATCH_MAX_CANDIDATES: z.coerce.number().int().positive().default(25),
  DISPATCH_MAX_ATTEMPTS: z.coerce.number().int().positive().default(10),
  OFFER_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
  RIDER_OFFLINE_SECONDS: z.coerce.number().int().positive().default(60),
  AVERAGE_RIDER_SPEED_KMH: z.coerce.number().positive().default(25),
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(1),
  ENABLE_IN_PROCESS_WORKER: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(1000),
  RIDER_SWEEP_INTERVAL_MS: z.coerce.number().int().positive().default(15000),
  ENABLE_EVAL_HOOKS: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  LLM_PROVIDER: z.enum(['openai_compatible', 'gemini']).default('openai_compatible'),
  LLM_API_URL: z.string().default('https://api.openai.com/v1/chat/completions'),
  LLM_API_KEY: z.string().default(''),
  LLM_MODEL: z.string().default('gpt-4o-mini'),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),
});

export type AppEnv = z.infer<typeof envSchema>;

export function loadEnv(overrides: Record<string, string | undefined> = process.env): AppEnv {
  return envSchema.parse(overrides);
}

export const env: AppEnv = loadEnv();
