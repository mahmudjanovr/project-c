import { asc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { subjects } from '../../db/schema.js';
import { writeAuditLog } from '../audit/audit.service.js';
import { requireAuth, requireRoles } from '../auth/auth.middleware.js';

const createSubjectSchema = z
  .object({
    name: z.string().trim().min(2).max(120),
  })
  .strict();

const updateSubjectSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((d) => d.name !== undefined || d.isActive !== undefined, {
    message: 'Kamida bitta maydon yuborilishi kerak.',
  });

const idParamSchema = z.object({ id: z.string().uuid() });

function getPgCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err
    ? (err as { code?: string }).code
    : undefined;
}

export async function registerSubjectRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/subjects', { preHandler: [requireAuth] }, async (_request, reply) => {
    const items = await app.db.select().from(subjects).orderBy(asc(subjects.name));
    return reply.send({ items });
  });

  app.post(
    '/api/subjects',
    { preHandler: [requireRoles('SYSTEM_ADMIN', 'TOP_MANAGER', 'MANAGER')] },
    async (request, reply) => {
      const parsed = createSubjectSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
      }

      const actor = request.authUser!;
      try {
        const created = await app.db.transaction(async (tx) => {
          const [subject] = await tx
            .insert(subjects)
            .values({ name: parsed.data.name })
            .returning();
          if (!subject) throw new Error('Failed to create subject');

          await writeAuditLog(tx, {
            actorUserId: actor.id,
            actorRole: actor.role,
            actorBranchId: null,
            action: 'SUBJECT_CREATED',
            entityType: 'subject',
            entityId: subject.id,
            metadata: { name: subject.name },
            ipAddress: request.ip,
            requestId: request.id,
          });
          return subject;
        });

        return reply.code(201).send({ subject: created });
      } catch (err) {
        if (getPgCode(err) === '23505') {
          return reply.code(409).send({
            error: 'SUBJECT_EXISTS',
            message: 'Bunday nomli fan allaqachon mavjud.',
          });
        }
        throw err;
      }
    },
  );

  app.patch(
    '/api/subjects/:id',
    { preHandler: [requireRoles('SYSTEM_ADMIN', 'TOP_MANAGER', 'MANAGER')] },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params);
      const parsed = updateSubjectSchema.safeParse(request.body);
      if (!params.success || !parsed.success) {
        return reply.code(400).send({ error: 'VALIDATION_ERROR' });
      }

      const actor = request.authUser!;
      try {
        const updated = await app.db.transaction(async (tx) => {
          const [subject] = await tx
            .update(subjects)
            .set({
              ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
              ...(parsed.data.isActive !== undefined ? { isActive: parsed.data.isActive } : {}),
              updatedAt: new Date(),
            })
            .where(eq(subjects.id, params.data.id))
            .returning();

          if (!subject) return null;

          await writeAuditLog(tx, {
            actorUserId: actor.id,
            actorRole: actor.role,
            actorBranchId: null,
            action: 'SUBJECT_UPDATED',
            entityType: 'subject',
            entityId: subject.id,
            metadata: parsed.data,
            ipAddress: request.ip,
            requestId: request.id,
          });
          return subject;
        });

        if (!updated) {
          return reply.code(404).send({ error: 'NOT_FOUND', message: 'Fan topilmadi.' });
        }
        return reply.send({ subject: updated });
      } catch (err) {
        if (getPgCode(err) === '23505') {
          return reply.code(409).send({
            error: 'SUBJECT_EXISTS',
            message: 'Bunday nomli fan allaqachon mavjud.',
          });
        }
        throw err;
      }
    },
  );
}
