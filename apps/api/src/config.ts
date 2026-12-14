import { z } from 'zod';

/** All configuration comes from environment variables (see .env.example). */
const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(8080),
  HOST: z.string().default('0.0.0.0'),
  DATABASE_URL: z.string().default('postgres://fuo:fuo@localhost:5432/fuo'),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  JWT_SECRET: z.string().min(32).default('dev-only-secret-change-me-dev-only-secret-change-me'),
  OTP_PEPPER: z.string().min(16).default('dev-only-otp-pepper-change-me'),
  ACCESS_TOKEN_TTL_S: z.coerce.number().default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().default(30),
  CORS_ORIGINS: z.string().default('*'),
  RATE_LIMIT_PER_MIN: z.coerce.number().default(300),
  /** In development the OTP is echoed in the API response so you can test without SMS. Never in production. */
  OTP_DEV_ECHO: z.union([z.boolean(), z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1')]).default(false),

  // Providers. "mock" works with no account; swap to a real provider when FUO has keys.
  SMS_PROVIDER: z.enum(['console', 'clickatell', 'twilio']).default('console'),
  CLICKATELL_API_KEY: z.string().optional(),
  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  TWILIO_FROM: z.string().optional(),

  PAYMENT_PROVIDER: z.enum(['mock', 'peach', 'paystack']).default('mock'),
  PEACH_ENTITY_ID: z.string().optional(),
  PEACH_ACCESS_TOKEN: z.string().optional(),
  PEACH_BASE_URL: z.string().default('https://eu-test.oppwa.com'),
  PAYSTACK_SECRET_KEY: z.string().optional(),

  ROUTING_PROVIDER: z.enum(['straight', 'osrm', 'google']).default('straight'),
  OSRM_URL: z.string().default('https://router.project-osrm.org'),
  GOOGLE_MAPS_API_KEY: z.string().optional(),

  // Dispatch
  OFFER_TIMEOUT_S: z.coerce.number().default(15),
  MAX_DISPATCH_ATTEMPTS: z.coerce.number().default(6),   // drivers who declined/ignored before we give up
  SEARCH_TIMEOUT_S: z.coerce.number().default(180),      // keep looking for a driver this long
  DISPATCH_RADIUS_M: z.coerce.number().default(12000),   // furthest a driver may be from the pickup
  // Search circles, nearest first: offer to drivers within 1.5 km; only when none there is free (or all declined), look within 3 km, etc.
  DISPATCH_RINGS_M: z.string().default('1500,3000,5000,8000,12000')
    .transform((v) => v.split(',').map((x) => Number(x.trim())).filter((x) => x > 0).sort((a, b) => a - b))
    .refine((l) => l.length > 0, 'DISPATCH_RINGS_M needs at least one distance in metres'),
  LOCATION_STALE_S: z.coerce.number().default(60),
  TIMEZONE: z.string().default('Africa/Johannesburg'),

  /** Address phones use to reach this API (used in signed upload links when STORAGE_PROVIDER=local). */
  PUBLIC_URL: z.string().default('http://localhost:8080'),
  /** 32-byte key (base64) that encrypts ID numbers and bank account numbers at rest. */
  DATA_ENCRYPTION_KEY: z.string().default('ZGV2LW9ubHktZGF0YS1rZXktY2hhbmdlLW1lLTMyYiE='),

  // Files: local (development) | s3 (AWS S3, Cloudflare R2, MinIO ...). AWS credentials come from the usual AWS_* variables.
  STORAGE_PROVIDER: z.enum(['local', 's3']).default('local'),
  UPLOAD_DIR: z.string().default('./var/uploads'),
  S3_BUCKET: z.string().optional(),
  S3_REGION: z.string().default('af-south-1'),
  S3_ENDPOINT: z.string().optional(),

  // Push notifications through Expo's push service (it delivers to Firebase and Apple for you).
  PUSH_PROVIDER: z.enum(['console', 'expo']).default('console'),
  EXPO_ACCESS_TOKEN: z.string().optional(),
  // WhatsApp (Meta Cloud API) for trusted-contact alerts
  WHATSAPP_PROVIDER: z.enum(['none', 'meta']).default('none'),
  META_WA_TOKEN: z.string().optional(),
  META_WA_PHONE_NUMBER_ID: z.string().optional(),
  // Masked calls between rider and driver
  CALL_PROVIDER: z.enum(['console', 'twilio']).default('console'),
  TWILIO_VOICE_FROM: z.string().optional(),
  // Flight status for airport pickups
  FLIGHT_PROVIDER: z.enum(['mock', 'aerodatabox']).default('mock'),
  AERODATABOX_API_KEY: z.string().optional(),
  // Identity checks (ID number + selfie)
  KYC_PROVIDER: z.enum(['mock', 'smileid']).default('mock'),
  SMILE_PARTNER_ID: z.string().optional(),
  SMILE_API_KEY: z.string().optional(),
  SMILE_BASE_URL: z.string().default('https://testapi.smileidentity.com/v1'),
  // Driver payouts: manual (bank bulk-payment file) | paystack (transfers API)
  PAYOUT_PROVIDER: z.enum(['manual', 'paystack']).default('manual'),
  // AI: chat translation and understanding spoken destinations. "none" uses the built-in rules only.
  AI_PROVIDER: z.enum(['none', 'anthropic']).default('none'),
  AI_MODEL: z.string().default('claude-opus-5-5'),
  /** Bearer token required to read /metrics. Empty = /metrics is off. */
  METRICS_TOKEN: z.string().default(''),
});

export type Config = z.infer<typeof Env>;

export function loadConfig(overrides: Partial<Record<keyof Config, unknown>> = {}): Config {
  // An empty line in .env (KEY=) means "use the default", not "use an empty string".
  const env = Object.fromEntries(Object.entries({ ...process.env, ...overrides }).filter(([, v]) => v !== ''));
  const cfg = Env.parse(env);
  if (Buffer.from(cfg.DATA_ENCRYPTION_KEY, 'base64').length !== 32) throw new Error('DATA_ENCRYPTION_KEY must be 32 bytes, base64-encoded');
  if (cfg.NODE_ENV === 'production') {
    if (cfg.JWT_SECRET.startsWith('dev-only') || cfg.OTP_PEPPER.startsWith('dev-only'))
      throw new Error('Set JWT_SECRET and OTP_PEPPER to strong random values in production');
    if (cfg.OTP_DEV_ECHO) throw new Error('OTP_DEV_ECHO must be off in production');
    if (cfg.PAYMENT_PROVIDER === 'mock') throw new Error('PAYMENT_PROVIDER=mock is not allowed in production (rides would be free). Use peach or paystack.');
    if (cfg.SMS_PROVIDER === 'console') throw new Error('SMS_PROVIDER=console is not allowed in production (codes would be written to logs). Use clickatell or twilio.');
    if (cfg.DATA_ENCRYPTION_KEY.startsWith('ZGV2LW9ubHkt')) throw new Error('Set DATA_ENCRYPTION_KEY to a new random 32-byte key in production');
    if (cfg.KYC_PROVIDER === 'mock') throw new Error('KYC_PROVIDER=mock is not allowed in production (identities would not be checked). Use smileid.');
    if (cfg.STORAGE_PROVIDER === 'local') console.warn('WARNING: STORAGE_PROVIDER=local keeps files on this server only; use s3 when running more than one server.');
    for (const [k, v] of [['PUSH_PROVIDER', 'console'], ['CALL_PROVIDER', 'console'], ['FLIGHT_PROVIDER', 'mock']] as const)
      if (cfg[k] === v) console.warn(`WARNING: ${k}=${v} is a test-mode provider.`);
    if (cfg.ROUTING_PROVIDER === 'straight') console.warn('WARNING: ROUTING_PROVIDER=straight estimates distance; use osrm or google before charging real riders.');
  }
  return cfg;
}
