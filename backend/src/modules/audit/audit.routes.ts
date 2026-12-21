import { desc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { auditLogs } from '../../db/schema.js';
import { requireRoles } from '../auth/auth.middleware.js';

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export async function registerAuditRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/api/audit-logs',
    {
      preHandler: [requireRoles('SYSTEM_ADMIN', 'TOP_MANAGER', 'MANAGER', 'BRANCH_ADMIN')],
    },
    async (request, reply) => {
      const parsed = listQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'VALIDATION_ERROR',
          details: parsed.error.flatten(),
        });
      }

      const actor = request.authUser!;
      const rows =
        actor.role === 'BRANCH_ADMIN'
          ? await app.db
              .select()
              .from(auditLogs)
              .where(eq(auditLogs.actorBranchId, actor.branchId!))
              .orderBy(desc(auditLogs.occurredAt))
              .limit(parsed.data.limit)
          : await app.db
              .select()
              .from(auditLogs)
              .orderBy(desc(auditLogs.occurredAt))
              .limit(parsed.data.limit);

      return reply.send({
        items: rows.map((row) => ({
          ...row,
          id: row.id.toString(),
        })),
      });
    },
  );
}
