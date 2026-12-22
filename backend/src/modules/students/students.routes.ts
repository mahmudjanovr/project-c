import { and, asc, eq, gt, inArray, isNull, lte, or } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { groupMemberships, groupTeacherAssignments, students } from '../../db/schema.js';
import { writeAuditLog } from '../audit/audit.service.js';
import { requireAuth, requireRoles } from '../auth/auth.middleware.js';

const createStudentSchema = z
  .object({
    branchId: z.string().uuid().optional(),
    fullName: z.string().trim().min(2).max(150),
    phone: z.string().trim().min(5).max(30).nullable().optional(),
  })
  .strict();

const updateStudentSchema = z
  .object({
    fullName: z.string().trim().min(2).max(150).optional(),
    phone: z.string().trim().min(5).max(30).nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine(
    (d) => d.fullName !== undefined || d.phone !== undefined || d.isActive !== undefined,
    { message: 'Kamida bitta maydon yuborilishi kerak.' },
  );

const idParamSchema = z.object({ id: z.string().uuid() });

export async function registerStudentRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/students', { preHandler: [requireAuth] }, async (request, reply) => {
    const actor = request.authUser!;

    if (actor.role === 'BRANCH_ADMIN') {
      const items = await app.db
        .select()
        .from(students)
        .where(eq(students.branchId, actor.branchId!))
        .orderBy(asc(students.fullName));
      return reply.send({ items });
    }

    if (actor.role === 'TEACHER') {
      const now = new Date();
      const assignedGroups = await app.db
        .select({ groupId: groupTeacherAssignments.groupId })
        .from(groupTeacherAssignments)
        .where(
          and(
            eq(groupTeacherAssignments.teacherId, actor.id),
            lte(groupTeacherAssignments.effectiveFrom, now),
            or(
              isNull(groupTeacherAssignments.effectiveTo),
              gt(groupTeacherAssignments.effectiveTo, now),
            ),
          ),
        );

      const groupIds = assignedGroups.map((g) => g.groupId);
      if (groupIds.length === 0) {
        return reply.send({ items: [] });
      }

      const memberRows = await app.db
        .select({ studentId: groupMemberships.studentId })
        .from(groupMemberships)
        .where(
          and(
            inArray(groupMemberships.groupId, groupIds),
            eq(groupMemberships.branchId, actor.branchId!),
            lte(groupMemberships.effectiveFrom, now),
            or(isNull(groupMemberships.effectiveTo), gt(groupMemberships.effectiveTo, now)),
          ),
        );

      const studentIds = [...new Set(memberRows.map((m) => m.studentId))];
      if (studentIds.length === 0) {
        return reply.send({ items: [] });
      }

      const items = await app.db
        .select()
        .from(students)
        .where(and(inArray(students.id, studentIds), eq(students.branchId, actor.branchId!)))
        .orderBy(asc(students.fullName));
      return reply.send({ items });
    }

    const items = await app.db.select().from(students).orderBy(asc(students.fullName));
    return reply.send({ items });
  });

  app.post(
    '/api/students',
    { preHandler: [requireRoles('SYSTEM_ADMIN', 'TOP_MANAGER', 'BRANCH_ADMIN')] },
    async (request, reply) => {
      const parsed = createStudentSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
      }

      const actor = request.authUser!;
      if (
        actor.role === 'BRANCH_ADMIN' &&
        parsed.data.branchId !== undefined &&
        parsed.data.branchId !== actor.branchId
      ) {
        return reply.code(403).send({
          error: 'FORBIDDEN',
          message: 'Boshqa filialga o‘quvchi qo‘shish taqiqlangan.',
        });
      }

      const targetBranchId =
        actor.role === 'BRANCH_ADMIN' ? actor.branchId! : parsed.data.branchId;
      if (!targetBranchId) {
        return reply.code(400).send({
          error: 'VALIDATION_ERROR',
          message: 'Filial tanlanishi shart.',
        });
      }

      const created = await app.db.transaction(async (tx) => {
        const [student] = await tx
          .insert(students)
          .values({
            branchId: targetBranchId,
            fullName: parsed.data.fullName,
            phone: parsed.data.phone ?? null,
          })
          .returning();

        if (!student) throw new Error('Failed to create student');

        await writeAuditLog(tx, {
          actorUserId: actor.id,
          actorRole: actor.role,
          actorBranchId: student.branchId,
          action: 'STUDENT_CREATED',
          entityType: 'student',
          entityId: student.id,
          metadata: { fullName: student.fullName },
          ipAddress: request.ip,
          requestId: request.id,
        });
        return student;
      });

      return reply.code(201).send({ student: created });
    },
  );

  app.patch(
    '/api/students/:id',
    { preHandler: [requireRoles('SYSTEM_ADMIN', 'TOP_MANAGER', 'BRANCH_ADMIN')] },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params);
      const parsed = updateStudentSchema.safeParse(request.body);
      if (!params.success || !parsed.success) {
        return reply.code(400).send({ error: 'VALIDATION_ERROR' });
      }

      const actor = request.authUser!;
      const existingRows = await app.db
        .select()
        .from(students)
        .where(eq(students.id, params.data.id))
        .limit(1);

      const existing = existingRows[0];
      if (!existing) {
        return reply.code(404).send({ error: 'NOT_FOUND', message: 'O‘quvchi topilmadi.' });
      }

      if (actor.role === 'BRANCH_ADMIN' && existing.branchId !== actor.branchId) {
        return reply.code(403).send({
          error: 'FORBIDDEN',
          message: 'Boshqa filial o‘quvchisini tahrirlash taqiqlangan.',
        });
      }

      const updated = await app.db.transaction(async (tx) => {
        const [student] = await tx
          .update(students)
          .set({
            ...(parsed.data.fullName !== undefined ? { fullName: parsed.data.fullName } : {}),
            ...(parsed.data.phone !== undefined ? { phone: parsed.data.phone } : {}),
            ...(parsed.data.isActive !== undefined ? { isActive: parsed.data.isActive } : {}),
            updatedAt: new Date(),
          })
          .where(eq(students.id, params.data.id))
          .returning();

        if (!student) return null;

        await writeAuditLog(tx, {
          actorUserId: actor.id,
          actorRole: actor.role,
          actorBranchId: student.branchId,
          action: 'STUDENT_UPDATED',
          entityType: 'student',
          entityId: student.id,
          metadata: parsed.data,
          ipAddress: request.ip,
          requestId: request.id,
        });
        return student;
      });

      return reply.send({ student: updated });
    },
  );
}
