import { asc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { branches } from '../../db/schema.js';
import { writeAuditLog } from '../audit/audit.service.js';
import { requireAuth, requireRoles } from '../auth/auth.middleware.js';

const createBranchSchema = z
  .object({
    name: z.string().trim().min(2).max(120),
  })
  .strict();

const updateBranchSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((data) => data.name !== undefined || data.isActive !== undefined, {
    message: 'Kamida bitta maydon yuborilishi kerak.',
  });

const idParamSchema = z.object({
  id: z.string().uuid(),
});

function isPgUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: string }).code === '23505'
  );
}

export async function registerBranchRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/branches', { preHandler: [requireAuth] }, async (request, reply) => {
    const actor = request.authUser!;

    if (actor.role === 'TEACHER') {
      if (!actor.branchId) {
        return reply.send({ items: [] });
      }
      const rows = await app.db
        .select()
        .from(branches)
        .where(eq(branches.id, actor.branchId))
        .orderBy(asc(branches.name));
      return reply.send({ items: rows });
    }

    const rows =
      actor.role === 'BRANCH_ADMIN'
        ? await app.db
            .select()
            .from(branches)
            .where(eq(branches.id, actor.branchId!))
            .orderBy(asc(branches.name))
        : await app.db.select().from(branches).orderBy(asc(branches.name));

    return reply.send({ items: rows });
  });

  app.get('/api/branches/:id', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = idParamSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: 'VALIDATION_ERROR' });
    }

    const actor = request.authUser!;
    if (
      (actor.role === 'BRANCH_ADMIN' || actor.role === 'TEACHER') &&
      actor.branchId !== params.data.id
    ) {
      return reply.code(403).send({
        error: 'FORBIDDEN',
        message: 'Boshqa filial ma’lumotlariga kirish taqiqlangan.',
      });
    }

    const rows = await app.db
      .select()
      .from(branches)
      .where(eq(branches.id, params.data.id))
      .limit(1);

    const branch = rows[0];
    if (!branch) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Filial topilmadi.' });
    }

    return reply.send({ branch });
  });

  app.post(
    '/api/branches',
    { preHandler: [requireRoles('SYSTEM_ADMIN', 'TOP_MANAGER')] },
    async (request, reply) => {
      const parsed = createBranchSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'VALIDATION_ERROR',
          details: parsed.error.flatten(),
        });
      }

      const actor = request.authUser!;

      try {
        const created = await app.db.transaction(async (tx) => {
          const [branch] = await tx
            .insert(branches)
            .values({ name: parsed.data.name })
            .returning();

          if (!branch) {
            throw new Error('Failed to create branch');
          }

          await writeAuditLog(tx, {
            actorUserId: actor.id,
            actorRole: actor.role,
            actorBranchId: branch.id,
            action: 'BRANCH_CREATED',
            entityType: 'branch',
            entityId: branch.id,
            metadata: { name: branch.name },
            ipAddress: request.ip,
            requestId: request.id,
          });

          return branch;
        });

        return reply.code(201).send({ branch: created });
      } catch (err) {
        if (isPgUniqueViolation(err)) {
          return reply.code(409).send({
            error: 'BRANCH_NAME_EXISTS',
            message: 'Bunday nomli filial allaqachon mavjud.',
          });
        }
        throw err;
      }
    },
  );

  app.patch(
    '/api/branches/:id',
    { preHandler: [requireRoles('SYSTEM_ADMIN', 'TOP_MANAGER')] },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params);
      const parsed = updateBranchSchema.safeParse(request.body);
      if (!params.success || !parsed.success) {
        return reply.code(400).send({
          error: 'VALIDATION_ERROR',
          details: !parsed.success ? parsed.error.flatten() : undefined,
        });
      }

      const actor = request.authUser!;

      try {
        const updated = await app.db.transaction(async (tx) => {
          const [branch] = await tx
            .update(branches)
            .set({
              ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
              ...(parsed.data.isActive !== undefined ? { isActive: parsed.data.isActive } : {}),
              updatedAt: new Date(),
            })
            .where(eq(branches.id, params.data.id))
            .returning();

          if (!branch) {
            return null;
          }

          await writeAuditLog(tx, {
            actorUserId: actor.id,
            actorRole: actor.role,
            actorBranchId: branch.id,
            action: 'BRANCH_UPDATED',
            entityType: 'branch',
            entityId: branch.id,
            metadata: parsed.data,
            ipAddress: request.ip,
            requestId: request.id,
          });

          return branch;
        });

        if (!updated) {
          return reply.code(404).send({ error: 'NOT_FOUND', message: 'Filial topilmadi.' });
        }

        return reply.send({ branch: updated });
      } catch (err) {
        if (isPgUniqueViolation(err)) {
          return reply.code(409).send({
            error: 'BRANCH_NAME_EXISTS',
            message: 'Bunday nomli filial allaqachon mavjud.',
          });
        }
        throw err;
      }
    },
  );
}
