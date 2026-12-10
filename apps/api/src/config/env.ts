import { z } from 'zod';

const DISALLOWED_PRODUCTION_SECRETS = new Set([
  'change-me',
  'change-this-in-production',
  'change-this-password',
]);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_HOST: z.string().default('0.0.0.0'),
  API_PORT: z.coerce.number().int().positive().default(3333),
  API_LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  API_PUBLIC_URL: z.preprocess((value) => value === '' ? undefined : value, z.string().url().optional()),
  CRM_API_BASE_URL: z.preprocess((value) => value === '' ? undefined : value, z.string().url().optional()),
  CRM_API_TOKEN: z.preprocess((value) => value === '' ? undefined : value, z.string().min(1).optional()),
  CRM_SYNC_INTERVAL_SECONDS: z.coerce.number().int().min(30).max(86400).default(300),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1).optional(),
  QUEUE_WEBHOOK_CONCURRENCY: z.coerce.number().int().positive().default(4),
  SESSION_SECRET: z.string().min(8),
  SITE_ATTRIBUTION_HMAC_SECRET: z.string().optional(),
  SITE_ATTRIBUTION_HMAC_SECRET_SECONDARY: z.preprocess(
    (value) => value === '' ? undefined : value,
    z.string().optional(),
  ),
  SITE_ATTRIBUTION_JWKS_URL: z.preprocess(
    (value) => value === '' ? undefined : value,
    z.string().url().optional(),
  ),
  WHATSAPP_ATTRIBUTION_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(90),
  WEB_APP_URL: z.string().url(),
  WEB_PUSH_VAPID_PUBLIC_KEY: z.string().min(1).optional(),
  WEB_PUSH_VAPID_PRIVATE_KEY: z.string().min(1).optional(),
  WEB_PUSH_SUBJECT: z.string().min(1).optional(),
  ADMIN_BOOTSTRAP_EMAIL: z.string().email().optional(),
  ADMIN_BOOTSTRAP_PASSWORD: z.string().min(8).optional(),
  ADMIN_BOOTSTRAP_NAME: z.string().min(2).optional(),
});

export type AppEnv = z.infer<typeof envSchema>;

export function loadEnv(): AppEnv {
  const parsed = envSchema.safeParse(process.env);

  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    throw new Error(`Invalid API environment: ${issues}`);
  }

  for (const [name, secret] of [
    ['SITE_ATTRIBUTION_HMAC_SECRET', parsed.data.SITE_ATTRIBUTION_HMAC_SECRET],
    ['SITE_ATTRIBUTION_HMAC_SECRET_SECONDARY', parsed.data.SITE_ATTRIBUTION_HMAC_SECRET_SECONDARY],
  ] as const) {
    if (secret !== undefined && Buffer.byteLength(secret, 'utf8') < 32) {
      throw new Error(`Invalid API environment: ${name} must contain at least 32 bytes.`);
    }
  }

  if (parsed.data.SITE_ATTRIBUTION_JWKS_URL) {
    const jwksUrl = new URL(parsed.data.SITE_ATTRIBUTION_JWKS_URL);
    if (
      jwksUrl.pathname !== '/.well-known/chatflow-attribution-jwks.json'
      || jwksUrl.search
      || jwksUrl.hash
      || jwksUrl.username
      || jwksUrl.password
      || (parsed.data.NODE_ENV === 'production' && (jwksUrl.protocol !== 'https:' || jwksUrl.hostname !== 'sermst.com.br'))
    ) {
      throw new Error('Invalid API environment: SITE_ATTRIBUTION_JWKS_URL must use the Site HTTPS key endpoint.');
    }
  }

  if (parsed.data.NODE_ENV === 'production') {
    if (DISALLOWED_PRODUCTION_SECRETS.has(parsed.data.SESSION_SECRET)) {
      throw new Error('Invalid API environment: SESSION_SECRET must be replaced before running in production.');
    }

    if (
      parsed.data.ADMIN_BOOTSTRAP_PASSWORD
      && DISALLOWED_PRODUCTION_SECRETS.has(parsed.data.ADMIN_BOOTSTRAP_PASSWORD)
    ) {
      throw new Error('Invalid API environment: ADMIN_BOOTSTRAP_PASSWORD must be replaced or removed before running in production.');
    }

    const hasPartialWebPushConfig =
      Boolean(parsed.data.WEB_PUSH_VAPID_PUBLIC_KEY)
      || Boolean(parsed.data.WEB_PUSH_VAPID_PRIVATE_KEY)
      || Boolean(parsed.data.WEB_PUSH_SUBJECT);

    const hasFullWebPushConfig =
      Boolean(parsed.data.WEB_PUSH_VAPID_PUBLIC_KEY)
      && Boolean(parsed.data.WEB_PUSH_VAPID_PRIVATE_KEY)
      && Boolean(parsed.data.WEB_PUSH_SUBJECT);

    if (hasPartialWebPushConfig && !hasFullWebPushConfig) {
      throw new Error(
        'Invalid API environment: WEB_PUSH_VAPID_PUBLIC_KEY, WEB_PUSH_VAPID_PRIVATE_KEY e WEB_PUSH_SUBJECT devem ser configurados juntos.',
      );
    }
  }

  if (Boolean(parsed.data.CRM_API_BASE_URL) !== Boolean(parsed.data.CRM_API_TOKEN)) {
    throw new Error('Invalid API environment: CRM_API_BASE_URL and CRM_API_TOKEN must be configured together.');
  }

  return parsed.data;
}
