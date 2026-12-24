import { checkProduction } from './production.js';
import 'dotenv/config';
import { z } from 'zod';

const boolFromEnv = (defaultValue: boolean) =>
  z.enum(['true', 'false'])
    .default(defaultValue ? 'true' : 'false')
    .transform((value) => value === 'true');

const radiusStepsFromEnv = z.string().default('3,6,10,15').transform((value, ctx) => {
  const steps = value
    .split(',')
    .map((part) => Number(part.trim()))
    .filter((num) => Number.isFinite(num) && num > 0);
  if (steps.length === 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'DISPATCH_RADIUS_STEPS_KM must contain positive numbers' });
    return z.NEVER;
  }
  return steps;
});

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.string().url().regex(/^postgres(ql)?:\/\//),
  REDIS_URL: z.string().url().default('redis://localhost:6381/0'),
  JWT_SECRET: z.string().min(32).default('dev-only-change-this-secret-before-deploy-please'),
  JWT_EXPIRES_IN: z.string().default('24h'),
  PAYMENT_WEBHOOK_SECRET: z.string().min(1).default('whsec_aiopen_r2_test'),
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),
  ENABLE_EVAL_ENDPOINTS: boolFromEnv(false),
  RUN_WORKER_IN_PROCESS: boolFromEnv(false),
  OFFER_TTL_SECONDS: z.coerce.number().positive().default(30),
  DISPATCH_ADAPTIVE_BATCH: boolFromEnv(true),
  DISPATCH_BATCH_ENABLED: boolFromEnv(true),
  DISPATCH_BATCH_WINDOW_MS: z.coerce.number().int().min(250).max(500).default(250),
  DISPATCH_PREP_LOOKAHEAD_MIN: z.coerce.number().int().min(1).max(30).default(3),
  DISPATCH_STRATEGY: z.enum(['nearest_available', 'weighted_greedy']).default('weighted_greedy'),
  H3_ENABLED: boolFromEnv(true),
  DISPATCH_ZONES: z.coerce.number().int().min(1).max(16).default(1),
  DISPATCH_WORKER_ZONE: z.coerce.number().int().min(-1).default(-1),
  H3_CITY: z.string().regex(/^[a-zA-Z0-9_-]+$/).default('default'),
  GPS_MAX_SPEED_KMH: z.coerce.number().finite().positive().default(120),
  GPS_MAX_ACCURACY_M: z.coerce.number().finite().positive().default(100),
  OSRM_URL: z.union([z.literal(''), z.string().url().regex(/^https?:\/\//)]).default(''),
  OSRM_TIMEOUT_MS: z.coerce.number().int().min(1).max(3000).default(300),
  OSRM_MAX_SNAP_METERS: z.coerce.number().finite().positive().default(200),
  OSRM_SHORTLIST: z.coerce.number().int().min(1).max(50).default(12),
  DISPATCH_MAX_DETOUR_MIN: z.coerce.number().finite().nonnegative().default(5),
  DISPATCH_MAX_FOOD_WAIT_MIN: z.coerce.number().finite().positive().default(20),
  DISPATCH_PREFER_IDLE: boolFromEnv(true),
  DISPATCH_IDLE_ETA_TOLERANCE_MIN: z.coerce.number().finite().nonnegative().default(3),
  DISPATCH_WEIGHT_ETA: z.coerce.number().min(0).max(1).default(0.35),
  DISPATCH_WEIGHT_LOAD: z.coerce.number().min(0).max(1).default(0.25),
  DISPATCH_WEIGHT_DETOUR: z.coerce.number().min(0).max(1).default(0.15),
  DISPATCH_WEIGHT_IDLE: z.coerce.number().min(0).max(1).default(0.1),
  DISPATCH_WEIGHT_ACCEPTANCE: z.coerce.number().min(0).max(1).default(0.1),
  DISPATCH_WEIGHT_FRESHNESS: z.coerce.number().min(0).max(1).default(0.05),
  DISPATCH_INITIAL_RADIUS_KM: z.coerce.number().positive().default(3),
  DISPATCH_RADIUS_STEPS_KM: radiusStepsFromEnv,
  DISPATCH_MAX_ATTEMPTS: z.coerce.number().int().positive().default(8),
  DISPATCH_RETRY_BASE_MS: z.coerce.number().int().positive().default(2_000),
  DISPATCH_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(8),
  RIDER_OFFLINE_THRESHOLD_SECONDS: z.coerce.number().int().positive().default(60),
  RIDER_DROPOUT_GRACE_SECONDS: z.coerce.number().int().positive().default(60),
  RIDER_AVG_SPEED_KMH: z.coerce.number().positive().default(25),
  RIDER_DEFAULT_CAPACITY: z.coerce.number().int().min(1).max(10).default(2),
  RESTAURANT_PREP_ETA_MIN: z.coerce.number().int().nonnegative().default(10),
  SWEEPER_INTERVAL_MS: z.coerce.number().int().min(200).default(5_000),
  LOCATION_HISTORY_SAMPLE_SECONDS: z.coerce.number().int().positive().default(30),
  SSE_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().min(500).default(15_000),
  SSE_MAX_CONNECTIONS_PER_USER: z.coerce.number().int().min(1).default(10),
  SSE_MAX_CONNECTIONS_GLOBAL: z.coerce.number().int().min(1).default(5_000),
  LLM_PROVIDER: z.enum(['bedrock', 'gemini', 'none']).default('none'),
  BEDROCK_REGION: z.string().default('us-east-1'),
  BEDROCK_MODEL_ID: z.string().default('amazon.nova-lite-v1:0'),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().default('gemini-3.5-flash-lite'),
  LLM_TIMEOUT_MS: z.coerce.number().int().min(500).default(8_000),
  RATE_LIMIT_ENABLED: boolFromEnv(true),
  RATE_LIMIT_DEFAULT_PER_MIN: z.coerce.number().int().min(1).default(120),
  RATE_LIMIT_LOCATION_PER_MIN: z.coerce.number().int().min(1).default(30),
  RATE_LIMIT_SUPPORT_PER_MIN: z.coerce.number().int().min(1).default(20),
  CORS_ORIGIN: z.string().default(process.env.NODE_ENV === 'production' ? 'disabled' : '*'),
  TRUST_PROXY_HOP: boolFromEnv(false),
  REQUIRE_WORKER_HEARTBEAT: boolFromEnv(false),
});

const result = envSchema.safeParse(process.env);
if (!result.success) {
  throw new Error(`Invalid environment fields: ${result.error.issues.map(issue => issue.path.join(".")).join(", ")}`);
}

if (result.data.DISPATCH_STRATEGY === 'weighted_greedy' &&
    !Object.entries(result.data).some(([key, value]) => key.startsWith('DISPATCH_WEIGHT_') && Number(value) > 0)) {
  throw new Error('At least one dispatch weight must be positive');
}

checkProduction(result.data);

if (result.data.DISPATCH_WORKER_ZONE >= result.data.DISPATCH_ZONES) {
  throw new Error('DISPATCH_WORKER_ZONE must be -1 or a configured zone index');
}
export const config = result.data;
export type AppConfig = typeof config;
