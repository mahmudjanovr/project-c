import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  ALLOWED_ORIGINS: z
    .string()
    .default('http://localhost:5173')
    .transform((v) =>
      v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  DATABASE_URL: z.string().min(1),
  ADMIN_DATABASE_URL: z.string().min(1).optional(),
  APP_DB_USER: z.string().min(1).default('educore_app'),
  SESSION_COOKIE_NAME: z.string().min(1).default('educore_session'),
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(12),
  COOKIE_SECURE: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  LOGIN_RATE_LIMIT_IP_MAX: z.coerce.number().int().min(1).default(20),
  LOGIN_RATE_LIMIT_EMAIL_MAX: z.coerce.number().int().min(1).default(5),
  LOGIN_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).default(15 * 60 * 1000),
}).transform((data) => {
  if (data.NODE_ENV === 'production' && data.COOKIE_SECURE === false) {
    throw new Error('COOKIE_SECURE cannot be false in production');
  }
  return {
    ...data,
    COOKIE_SECURE: data.NODE_ENV === 'production' ? true : (data.COOKIE_SECURE ?? false),
  };
});

export type AppEnv = z.infer<typeof envSchema>;

export function loadEnv(source: Record<string, string | undefined> = process.env): AppEnv {
  return envSchema.parse(source);
}
