import { and, eq, gt } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { branches, sessions, users, type UserRole } from '../../db/schema.js';
import { hashSessionToken } from '../../security/session.js';

export interface AuthenticatedUser {
  id: string;
  email: string;
  fullName: string;
  role: UserRole;
  branchId: string | null;
  branchName: string | null;
  sessionId: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: AuthenticatedUser;
  }
}

export async function requireAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const rawToken = request.cookies[request.server.env.SESSION_COOKIE_NAME];
  if (!rawToken) {
    return reply.code(401).send({
      error: 'UNAUTHENTICATED',
      message: 'Tizimga kirish talab qilinadi.',
    });
  }

  const tokenHash = hashSessionToken(rawToken);
  const now = new Date();

  const rows = await request.server.db
    .select({
      sessionId: sessions.id,
      userId: users.id,
      email: users.email,
      fullName: users.fullName,
      role: users.role,
      branchId: users.branchId,
      isActive: users.isActive,
      branchName: branches.name,
    })
    .from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id))
    .leftJoin(branches, eq(users.branchId, branches.id))
    .where(and(eq(sessions.tokenHash, tokenHash), gt(sessions.expiresAt, now)))
    .limit(1);

  const row = rows[0];
  if (!row || !row.isActive) {
    reply.clearCookie(request.server.env.SESSION_COOKIE_NAME, { path: '/' });
    return reply.code(401).send({
      error: 'UNAUTHENTICATED',
      message: 'Sessiya yaroqsiz yoki tugagan.',
    });
  }

  request.authUser = {
    id: row.userId,
    email: row.email,
    fullName: row.fullName,
    role: row.role,
    branchId: row.branchId,
    branchName: row.branchName,
    sessionId: row.sessionId,
  };
}

export function requireRoles(...allowedRoles: UserRole[]) {
  const allowed = new Set<UserRole>(allowedRoles);
  return async function roleGuard(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    await requireAuth(request, reply);
    if (reply.sent) {
      return;
    }

    if (!request.authUser || !allowed.has(request.authUser.role)) {
      return reply.code(403).send({
        error: 'FORBIDDEN',
        message: 'Bu amal uchun ruxsatingiz yo‘q.',
      });
    }
  };
}
