import { z } from 'zod';

const bool = z.enum(['true', 'false']).transform((v) => v === 'true');

/** Webhook keys published in the GHL webhook integration guide (current key, and the key that replaces it on 2026-12-21). */
const GHL_DEFAULT_WEBHOOK_KEYS = [
  '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAi2HR1srL4o18O8BRa7gVJY7G7bupbN3H9AwJrHCDiOg=\n-----END PUBLIC KEY-----',
  '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAzhX2Zu2n99HuGVhwjXS13e9gkypdaI/p6YN8XLpFLOY=\n-----END PUBLIC KEY-----',
];

const schema = z
  .object({
    APP_ENV: z.enum(['development', 'test', 'staging', 'production']),
    PORT: z.coerce.number().int().default(4000),
    APP_ORIGIN: z.url(),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
    DATABASE_URL: z.string().startsWith('postgres'),
    ENCRYPTION_KEY: z
      .string()
      .refine((k) => Buffer.from(k, 'base64').length === 32, 'ENCRYPTION_KEY must be 32 bytes, base64-encoded'),
    GHL_WRITES_ENABLED: bool.default(false),
    GHL_API_BASE_URL: z.url().default('https://services.leadconnectorhq.com'),
    GHL_WEBHOOK_PUBLIC_KEYS: z
      .string()
      .optional()
      // Env files cannot hold multi-line values portably, so PEM keys arrive with literal "\n" sequences.
      .transform((v) => (v ? v.split(',').map((k) => k.trim().replaceAll('\\n', '\n')) : GHL_DEFAULT_WEBHOOK_KEYS)),
    MFA_REQUIRED_FOR_PRIVILEGED: bool.default(true),
    SESSION_IDLE_MINUTES: z.coerce.number().int().min(5).default(60),
    SESSION_ABSOLUTE_HOURS: z.coerce.number().int().min(1).default(12),
    UPLOAD_MAX_BYTES: z.coerce.number().int().default(10 * 1024 * 1024),
    // Smart Lead Refinery: database uploads are much larger than ordinary imports and are kept encrypted on disk.
    REFINERY_MAX_BYTES: z.coerce.number().int().min(1024 * 1024).default(300 * 1024 * 1024),
    REFINERY_STORAGE_DIR: z.string().min(1).default('.data/refinery'),
    REFINERY_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(14),
  })
  .refine((c) => c.APP_ENV !== 'production' || c.APP_ORIGIN.startsWith('https://'), {
    message: 'APP_ORIGIN must use https in production',
    path: ['APP_ORIGIN'],
  });

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  return parsed.data;
}

export const config = loadConfig();
