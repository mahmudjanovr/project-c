import { and, asc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { branches, sessions, USER_ROLES, users } from '../../db/schema.js';
import { hashPassword, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from '../../security/password.js';
import { writeAuditLog } from '../audit/audit.service.js';
import { requireRoles } from '../auth/auth.middleware.js';

const createUserSchema = z
  .object({
    email: z.string().trim().email().max(255),
    fullName: z.string().trim().min(2).max(150),
    password: z.string().min(MIN_PASSWORD_LENGTH).max(MAX_PASSWORD_LENGTH),
    role: z.enum(USER_ROLES),
    branchId: z.string().uuid().nullable().optional(),
  })
  .strict();

const updateUserSchema = z
  .object({
    fullName: z.string().trim().min(2).max(150).optional(),
    role: z.enum(USER_ROLES).optional(),
    branchId: z.string().uuid().nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine(
    (d) =>
      d.fullName !== undefined ||
      d.role !== undefined ||
      d.branchId !== undefined ||
      d.isActive !== undefined,
    { message: 'Kamida bitta maydon yuborilishi kerak.' },
  );

const idParamSchema = z.object({
  id: z.string().uuid(),
});

function getPgError(err: unknown): { code?: string; message?: string } {
  if (typeof err === 'object' && err !== null) {
    return err as { code?: string; message?: string };
  }
  return {};
}

export async function registerUserRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/api/users',
    { preHandler: [requireRoles('SYSTEM_ADMIN', 'TOP_MANAGER', 'BRANCH_ADMIN')] },
    async (request, reply) => {
      const actor = request.authUser!;

      const baseQuery = app.db
        .select({
          id: users.id,
          email: users.email,
          fullName: users.fullName,
          role: users.role,
          branchId: users.branchId,
          branchName: branches.name,
          isActive: users.isActive,
          createdAt: users.createdAt,
        })
        .from(users)
        .leftJoin(branches, eq(users.branchId, branches.id));

      const rows =
        actor.role === 'BRANCH_ADMIN'
          ? await baseQuery
              .where(eq(users.branchId, actor.branchId!))
              .orderBy(asc(users.fullName))
          : await baseQuery.orderBy(asc(users.fullName));

      return reply.send({ items: rows });
    },
  );

  app.post(
    '/api/users',
    { preHandler: [requireRoles('SYSTEM_ADMIN', 'TOP_MANAGER', 'BRANCH_ADMIN')] },
    async (request, reply) => {
      const parsed = createUserSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'VALIDATION_ERROR',
          details: parsed.error.flatten(),
        });
      }

      const actor = request.authUser!;
      if (actor.role === 'BRANCH_ADMIN') {
        if (parsed.data.role !== 'TEACHER') {
          return reply.code(403).send({
            error: 'FORBIDDEN',
            message: 'Filial administratori faqat o‘qituvchi hisoblarini yarata oladi.',
          });
        }
        if (
          parsed.data.branchId !== undefined &&
          parsed.data.branchId !== null &&
          parsed.data.branchId !== actor.branchId
        ) {
          return reply.code(403).send({
            error: 'FORBIDDEN',
            message: 'Boshqa filial uchun o‘qituvchi yaratish taqiqlangan.',
          });
        }
      }

      const normalizedEmail = parsed.data.email.toLowerCase();
      const branchId =
        actor.role === 'BRANCH_ADMIN' ? actor.branchId! : (parsed.data.branchId ?? null);
      const passwordHash = await hashPassword(parsed.data.password);

      try {
        const created = await app.db.transaction(async (tx) => {
          const [user] = await tx
            .insert(users)
            .values({
              email: normalizedEmail,
              fullName: parsed.data.fullName,
              passwordHash,
              role: parsed.data.role,
              branchId,
            })
            .returning({
              id: users.id,
              email: users.email,
              fullName: users.fullName,
              role: users.role,
              branchId: users.branchId,
              isActive: users.isActive,
              createdAt: users.createdAt,
            });

          if (!user) {
            throw new Error('Failed to create user');
          }

          await writeAuditLog(tx, {
            actorUserId: actor.id,
            actorRole: actor.role,
            actorBranchId: user.branchId,
            action: 'USER_CREATED',
            entityType: 'user',
            entityId: user.id,
            metadata: {
              email: user.email,
              role: user.role,
              branchId: user.branchId,
            },
            ipAddress: request.ip,
            requestId: request.id,
          });

          return user;
        });

        return reply.code(201).send({ user: created });
      } catch (err) {
        const { code } = getPgError(err);
        if (code === '23505') {
          return reply.code(409).send({
            error: 'EMAIL_EXISTS',
            message: 'Bu elektron pochta allaqachon ro‘yxatdan o‘tgan.',
          });
        }
        if (code === '23514' || code === '23503') {
          return reply.code(400).send({
            error: 'ROLE_BRANCH_CONSTRAINT_VIOLATION',
            message: 'Rol va filial bog‘liqligi noto‘g‘ri.',
          });
        }
        throw err;
      }
    },
  );

  app.patch(
    '/api/users/:id',
    { preHandler: [requireRoles('SYSTEM_ADMIN', 'TOP_MANAGER', 'BRANCH_ADMIN')] },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params);
      const parsed = updateUserSchema.safeParse(request.body);
      if (!params.success || !parsed.success) {
        return reply.code(400).send({
          error: 'VALIDATION_ERROR',
          details: !parsed.success ? parsed.error.flatten() : undefined,
        });
      }

      const actor = request.authUser!;

      if (actor.role === 'BRANCH_ADMIN') {
        if (parsed.data.role !== undefined && parsed.data.role !== 'TEACHER') {
          return reply.code(403).send({
            error: 'FORBIDDEN',
            message: 'Filial administratori foydalanuvchi rolini o‘zgartira olmaydi.',
          });
        }

        if (parsed.data.branchId !== undefined && parsed.data.branchId !== actor.branchId) {
          return reply.code(403).send({
            error: 'FORBIDDEN',
            message: 'Filial administratori o‘qituvchini boshqa filialga o‘tkaza olmaydi.',
          });
        }
      }

      try {
        const result = await app.db.transaction(async (tx) => {
          const existingRows = await tx
            .select()
            .from(users)
            .where(eq(users.id, params.data.id))
            .for('no key update')
            .limit(1);

          const existing = existingRows[0];
          if (!existing) {
            return { status: 'NOT_FOUND' as const };
          }

          if (
            actor.role === 'BRANCH_ADMIN' &&
            (existing.role !== 'TEACHER' || existing.branchId !== actor.branchId)
          ) {
            return {
              status: 'FORBIDDEN' as const,
              message: 'Filial administratori faqat o‘z filialidagi o‘qituvchilarni tahrirlay oladi.',
            };
          }

          const nextRole = parsed.data.role ?? existing.role;
          const nextBranchId =
            parsed.data.branchId !== undefined ? parsed.data.branchId : existing.branchId;
          const nextIsActive = parsed.data.isActive ?? existing.isActive;

          const updateWhere =
            actor.role === 'BRANCH_ADMIN'
              ? and(
                  eq(users.id, params.data.id),
                  eq(users.role, 'TEACHER'),
                  eq(users.branchId, actor.branchId!),
                )
              : eq(users.id, params.data.id);

          const [user] = await tx
            .update(users)
            .set({
              ...(parsed.data.fullName !== undefined ? { fullName: parsed.data.fullName } : {}),
              role: nextRole,
              branchId: nextBranchId,
              isActive: nextIsActive,
              updatedAt: new Date(),
            })
            .where(updateWhere)
            .returning({
              id: users.id,
              email: users.email,
              fullName: users.fullName,
              role: users.role,
              branchId: users.branchId,
              isActive: users.isActive,
              updatedAt: users.updatedAt,
            });

          if (!user) {
            return {
              status: 'FORBIDDEN' as const,
              message: 'Filial administratori faqat o‘z filialidagi o‘qituvchilarni tahrirlay oladi.',
            };
          }

          const shouldRevokeSessions =
            nextRole !== existing.role ||
            nextBranchId !== existing.branchId ||
            !nextIsActive;

          if (shouldRevokeSessions) {
            await tx.delete(sessions).where(eq(sessions.userId, user.id));
          }

          await writeAuditLog(tx, {
            actorUserId: actor.id,
            actorRole: actor.role,
            actorBranchId: user.branchId,
            action: 'USER_UPDATED',
            entityType: 'user',
            entityId: user.id,
            metadata: {
              previousRole: existing.role,
              nextRole: user.role,
              previousBranchId: existing.branchId,
              nextBranchId: user.branchId,
              isActive: user.isActive,
              sessionsRevoked: shouldRevokeSessions,
            },
            ipAddress: request.ip,
            requestId: request.id,
          });

          return { status: 'OK' as const, user };
        });

        if (result.status === 'NOT_FOUND') {
          return reply.code(404).send({ error: 'NOT_FOUND', message: 'Foydalanuvchi topilmadi.' });
        }
        if (result.status === 'FORBIDDEN') {
          return reply.code(403).send({ error: 'FORBIDDEN', message: result.message });
        }

        return reply.send({ user: result.user });
      } catch (err) {
        const { code, message } = getPgError(err);
        if (code === '23514' && message?.includes('LAST_SYSTEM_ADMIN_PROTECTED')) {
          return reply.code(409).send({
            error: 'LAST_SYSTEM_ADMIN_PROTECTED',
            message: 'Oxirgi faol tizim administratorini nofaol qilish yoki rolini o‘zgartirish mumkin emas.',
          });
        }
        if (code === '23514' || code === '23503') {
          return reply.code(400).send({
            error: 'ROLE_BRANCH_CONSTRAINT_VIOLATION',
            message: 'Rol va filial bog‘liqligi noto‘g‘ri.',
          });
        }
        throw err;
      }
    },
  );
}
