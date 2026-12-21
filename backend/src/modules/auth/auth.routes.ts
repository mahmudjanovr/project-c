import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { branches, sessions, users } from '../../db/schema.js';
import { verifyPassword } from '../../security/password.js';
import { generateSessionToken, hashSessionToken } from '../../security/session.js';
import { writeAuditLog } from '../audit/audit.service.js';
import { requireAuth } from './auth.middleware.js';

const loginSchema = z
  .object({
    email: z.string().trim().email().max(255),
    password: z.string().min(1).max(128),
  })
  .strict();

export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  app.post('/api/auth/login', async (request, reply) => {
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'VALIDATION_ERROR',
        message: 'Elektron pochta yoki parol noto‘g‘ri kiritildi.',
        details: parsed.error.flatten(),
      });
    }

    const normalizedEmail = parsed.data.email.toLowerCase();
    const clientIp = request.ip;

    const rateCheck = app.loginRateLimiter.consume(clientIp, normalizedEmail);
    if (!rateCheck.allowed) {
      await writeAuditLog(app.db, {
        action: 'AUTH_LOGIN_RATE_LIMITED',
        entityType: 'auth',
        entityId: normalizedEmail,
        metadata: {
          reason: rateCheck.reason,
          retryAfterSeconds: rateCheck.retryAfterSeconds,
        },
        ipAddress: clientIp,
        requestId: request.id,
      });

      return reply
        .header('Retry-After', String(rateCheck.retryAfterSeconds ?? 60))
        .code(429)
        .send({
          error: 'RATE_LIMITED',
          reason: rateCheck.reason,
          message: 'Juda ko‘p urinish. Keyinroq qayta urinib ko‘ring.',
        });
    }

    const rows = await app.db
      .select({
        id: users.id,
        email: users.email,
        fullName: users.fullName,
        passwordHash: users.passwordHash,
        role: users.role,
        branchId: users.branchId,
        isActive: users.isActive,
        branchName: branches.name,
      })
      .from(users)
      .leftJoin(branches, eq(users.branchId, branches.id))
      .where(eq(users.email, normalizedEmail))
      .limit(1);

    const user = rows[0];
    const passwordOk = user ? await verifyPassword(user.passwordHash, parsed.data.password) : false;

    if (!user || !user.isActive || !passwordOk) {
      await writeAuditLog(app.db, {
        actorUserId: user?.id ?? null,
        actorRole: user?.role ?? null,
        actorBranchId: user?.branchId ?? null,
        action: 'AUTH_LOGIN_FAILED',
        entityType: 'auth',
        entityId: normalizedEmail,
        metadata: {
          userExists: Boolean(user),
          isActive: user?.isActive ?? null,
        },
        ipAddress: clientIp,
        requestId: request.id,
      });

      return reply.code(401).send({
        error: 'INVALID_CREDENTIALS',
        message: 'Elektron pochta yoki parol noto‘g‘ri.',
      });
    }

    const rawToken = generateSessionToken();
    const tokenHash = hashSessionToken(rawToken);
    const expiresAt = new Date(Date.now() + app.env.SESSION_TTL_HOURS * 60 * 60 * 1000);

    await app.db.transaction(async (tx) => {
      await tx.insert(sessions).values({
        tokenHash,
        userId: user.id,
        expiresAt,
        ipAddress: clientIp,
        userAgent: typeof request.headers['user-agent'] === 'string'
          ? request.headers['user-agent'].slice(0, 500)
          : null,
      });

      await writeAuditLog(tx, {
        actorUserId: user.id,
        actorRole: user.role,
        actorBranchId: user.branchId,
        action: 'AUTH_LOGIN_SUCCESS',
        entityType: 'user',
        entityId: user.id,
        ipAddress: clientIp,
        requestId: request.id,
      });
    });

    app.loginRateLimiter.resetEmail(normalizedEmail);

    reply.setCookie(app.env.SESSION_COOKIE_NAME, rawToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: app.env.COOKIE_SECURE,
      path: '/',
      expires: expiresAt,
    });

    return reply.send({
      user: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        role: user.role,
        branchId: user.branchId,
        branchName: user.branchName,
      },
    });
  });

  app.post('/api/auth/logout', { preHandler: [requireAuth] }, async (request, reply) => {
    const actor = request.authUser!;

    await app.db.transaction(async (tx) => {
      await tx.delete(sessions).where(eq(sessions.id, actor.sessionId));
      await writeAuditLog(tx, {
        actorUserId: actor.id,
        actorRole: actor.role,
        actorBranchId: actor.branchId,
        action: 'AUTH_LOGOUT',
        entityType: 'user',
        entityId: actor.id,
        ipAddress: request.ip,
        requestId: request.id,
      });
    });

    reply.clearCookie(app.env.SESSION_COOKIE_NAME, { path: '/' });
    return reply.send({ ok: true });
  });

  app.get('/api/auth/me', { preHandler: [requireAuth] }, async (request, reply) => {
    const actor = request.authUser!;
    return reply.send({
      user: {
        id: actor.id,
        email: actor.email,
        fullName: actor.fullName,
        role: actor.role,
        branchId: actor.branchId,
        branchName: actor.branchName,
      },
    });
  });
}
