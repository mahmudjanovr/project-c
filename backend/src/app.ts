import cookie from '@fastify/cookie';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AppEnv } from './config/env.js';
import type { DbClient } from './db/client.js';
import { registerAttendanceRoutes } from './modules/attendance/attendance.routes.js';
import { registerAuditRoutes } from './modules/audit/audit.routes.js';
import { registerAuthRoutes } from './modules/auth/auth.routes.js';
import { registerBranchRoutes } from './modules/branches/branches.routes.js';
import { registerCoinLedgerRoutes } from './modules/coins/coin-ledger.routes.js';
import { registerGroupRoutes } from './modules/groups/groups.routes.js';
import { registerLessonRoutes } from './modules/lessons/lessons.routes.js';
import { registerStudentRoutes } from './modules/students/students.routes.js';
import { registerSubjectRoutes } from './modules/subjects/subjects.routes.js';
import { registerUserRoutes } from './modules/users/users.routes.js';
import { createCsrfOriginHook } from './security/csrf.js';
import { LoginRateLimiter } from './security/rate-limit.js';

declare module 'fastify' {
  interface FastifyInstance {
    db: DbClient;
    env: AppEnv;
    loginRateLimiter: LoginRateLimiter;
  }
}

export interface BuildAppOptions {
  db: DbClient;
  env: AppEnv;
  logger?: boolean;
}

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger ?? options.env.NODE_ENV !== 'test',
    trustProxy: false,
  });

  app.decorate('db', options.db);
  app.decorate('env', options.env);
  app.decorate(
    'loginRateLimiter',
    new LoginRateLimiter({
      ipMax: options.env.LOGIN_RATE_LIMIT_IP_MAX,
      emailMax: options.env.LOGIN_RATE_LIMIT_EMAIL_MAX,
      windowMs: options.env.LOGIN_RATE_LIMIT_WINDOW_MS,
    }),
  );

  await app.register(cookie);

  app.addHook('preHandler', createCsrfOriginHook(options.env.ALLOWED_ORIGINS));

  app.get('/api/health', async () => ({
    status: 'ok',
    timezone: 'Asia/Tashkent',
  }));

  await registerAuthRoutes(app);
  await registerBranchRoutes(app);
  await registerUserRoutes(app);
  await registerAuditRoutes(app);
  await registerSubjectRoutes(app);
  await registerStudentRoutes(app);
  await registerGroupRoutes(app);
  await registerLessonRoutes(app);
  await registerAttendanceRoutes(app);
  await registerCoinLedgerRoutes(app);

  return app;
}
