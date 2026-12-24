import { and, asc, eq, gt, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  groupMemberships,
  groups,
  groupTeacherAssignments,
  lessons,
  SCHEDULE_DAYS,
  students,
  subjects,
  users,
} from '../../db/schema.js';
import { writeAuditLog } from '../audit/audit.service.js';
import { requireAuth, requireRoles } from '../auth/auth.middleware.js';

const timeStringSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/);

const createGroupSchema = z
  .object({
    branchId: z.string().uuid().optional(),
    subjectId: z.string().uuid(),
    name: z.string().trim().min(2).max(120),
    scheduleDays: z.enum(SCHEDULE_DAYS),
    startTime: timeStringSchema,
    endTime: timeStringSchema,
  })
  .strict();

const updateGroupSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    scheduleDays: z.enum(SCHEDULE_DAYS).optional(),
    startTime: timeStringSchema.optional(),
    endTime: timeStringSchema.optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine(
    (d) =>
      d.name !== undefined ||
      d.scheduleDays !== undefined ||
      d.startTime !== undefined ||
      d.endTime !== undefined ||
      d.isActive !== undefined,
    { message: 'Kamida bitta maydon yuborilishi kerak.' },
  );

const assignTeacherSchema = z
  .object({
    teacherId: z.string().uuid(),
    effectiveFrom: z.string().datetime({ offset: true }),
    closePrevious: z.boolean().optional().default(false),
  })
  .strict();

const closeIntervalSchema = z
  .object({
    effectiveTo: z.string().datetime({ offset: true }),
  })
  .strict();

const enrollStudentSchema = z
  .object({
    studentId: z.string().uuid(),
    effectiveFrom: z.string().datetime({ offset: true }),
  })
  .strict();

const idParamSchema = z.object({ id: z.string().uuid() });
const assignmentParamSchema = z.object({
  id: z.string().uuid(),
  assignmentId: z.string().uuid(),
});
const membershipParamSchema = z.object({
  id: z.string().uuid(),
  membershipId: z.string().uuid(),
});

function getPgError(err: unknown): { code?: string; message?: string } {
  if (typeof err === 'object' && err !== null) {
    return err as { code?: string; message?: string };
  }
  return {};
}

function toTashkentTimestamp(dateStr: string, timeStr: string): Date {
  const hhmmss = timeStr.length === 5 ? `${timeStr}:00` : timeStr;
  return new Date(`${dateStr}T${hhmmss}+05:00`);
}

export async function registerGroupRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/groups', { preHandler: [requireAuth] }, async (request, reply) => {
    const actor = request.authUser!;

    if (actor.role === 'BRANCH_ADMIN') {
      const items = await app.db
        .select()
        .from(groups)
        .where(eq(groups.branchId, actor.branchId!))
        .orderBy(asc(groups.name));
      return reply.send({ items });
    }

    if (actor.role === 'TEACHER') {
      const now = new Date();
      const assignments = await app.db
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
      const groupIds = assignments.map((a) => a.groupId);
      if (groupIds.length === 0) {
        return reply.send({ items: [] });
      }
      const items = await app.db
        .select()
        .from(groups)
        .where(and(inArray(groups.id, groupIds), eq(groups.branchId, actor.branchId!)))
        .orderBy(asc(groups.name));
      return reply.send({ items });
    }

    const items = await app.db.select().from(groups).orderBy(asc(groups.name));
    return reply.send({ items });
  });

  app.post(
    '/api/groups',
    { preHandler: [requireRoles('SYSTEM_ADMIN', 'TOP_MANAGER', 'BRANCH_ADMIN')] },
    async (request, reply) => {
      const parsed = createGroupSchema.safeParse(request.body);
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
          message: 'Boshqa filialda guruh yaratish taqiqlangan.',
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

      const subjectRows = await app.db
        .select({ id: subjects.id, branchId: subjects.branchId })
        .from(subjects)
        .where(eq(subjects.id, parsed.data.subjectId))
        .limit(1);

      const subject = subjectRows[0];
      if (!subject) {
        return reply.code(404).send({ error: 'SUBJECT_NOT_FOUND', message: 'Fan topilmadi.' });
      }
      if (subject.branchId !== targetBranchId) {
        return reply.code(403).send({
          error: 'CROSS_BRANCH_SUBJECT',
          message: 'Guruh faqat o‘z filialiga tegishli fanga biriktirilishi mumkin.',
        });
      }

      try {
        const created = await app.db.transaction(async (tx) => {
          const [group] = await tx
            .insert(groups)
            .values({
              branchId: targetBranchId,
              subjectId: parsed.data.subjectId,
              name: parsed.data.name,
              scheduleDays: parsed.data.scheduleDays,
              startTime: parsed.data.startTime,
              endTime: parsed.data.endTime,
            })
            .returning();

          if (!group) throw new Error('Failed to create group');

          await writeAuditLog(tx, {
            actorUserId: actor.id,
            actorRole: actor.role,
            actorBranchId: group.branchId,
            action: 'GROUP_CREATED',
            entityType: 'group',
            entityId: group.id,
            metadata: {
              name: group.name,
              subjectId: group.subjectId,
              scheduleDays: group.scheduleDays,
              startTime: group.startTime,
              endTime: group.endTime,
            },
            ipAddress: request.ip,
            requestId: request.id,
          });
          return group;
        });

        return reply.code(201).send({ group: created });
      } catch (err) {
        const pgErr = getPgError(err);
        if (pgErr.code === '23514' || pgErr.code === '23503') {
          return reply.code(400).send({ error: 'CONSTRAINT_VIOLATION', message: pgErr.message });
        }
        throw err;
      }
    },
  );

  // Updating a group's schedule affects ONLY future lessons that have not started.
  app.patch(
    '/api/groups/:id',
    { preHandler: [requireRoles('SYSTEM_ADMIN', 'TOP_MANAGER', 'BRANCH_ADMIN')] },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params);
      const parsed = updateGroupSchema.safeParse(request.body);
      if (!params.success || !parsed.success) {
        return reply.code(400).send({
          error: 'VALIDATION_ERROR',
          details: !parsed.success ? parsed.error.flatten() : undefined,
        });
      }

      const actor = request.authUser!;
      const existingRows = await app.db
        .select()
        .from(groups)
        .where(eq(groups.id, params.data.id))
        .limit(1);
      const existing = existingRows[0];
      if (!existing) {
        return reply.code(404).send({ error: 'NOT_FOUND', message: 'Guruh topilmadi.' });
      }
      if (actor.role === 'BRANCH_ADMIN' && existing.branchId !== actor.branchId) {
        return reply.code(403).send({ error: 'FORBIDDEN' });
      }

      try {
        const result = await app.db.transaction(async (tx) => {
          const isScheduleTimeUpdate =
            parsed.data.startTime !== undefined || parsed.data.endTime !== undefined;

          if (isScheduleTimeUpdate) {
            await tx.execute(
              sql`SELECT pg_advisory_xact_lock(1003, hashtext(${params.data.id}::text))`,
            );
          }

          const currentRows = await tx
            .select()
            .from(groups)
            .where(eq(groups.id, params.data.id))
            .for('no key update')
            .limit(1);
          const current = currentRows[0];
          if (!current) {
            return null;
          }

          const nextStartTime = parsed.data.startTime ?? current.startTime;
          const nextEndTime = parsed.data.endTime ?? current.endTime;

          const [group] = await tx
            .update(groups)
            .set({
              ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
              ...(parsed.data.scheduleDays !== undefined
                ? { scheduleDays: parsed.data.scheduleDays }
                : {}),
              ...(parsed.data.startTime !== undefined ? { startTime: nextStartTime } : {}),
              ...(parsed.data.endTime !== undefined ? { endTime: nextEndTime } : {}),
              ...(parsed.data.isActive !== undefined ? { isActive: parsed.data.isActive } : {}),
              updatedAt: new Date(),
            })
            .where(eq(groups.id, params.data.id))
            .returning();

          if (!group) throw new Error('Group update failed');

          let updatedFutureLessons = 0;
          if (isScheduleTimeUpdate) {
            const now = new Date();
            const futureLessons = await tx
              .select()
              .from(lessons)
              .where(
                and(
                  eq(lessons.groupId, group.id),
                  eq(lessons.status, 'SCHEDULED'),
                  gt(lessons.scheduledStartAt, now),
                ),
              )
              .orderBy(asc(lessons.id));

            if (futureLessons.length > 0) {
              const plannedUpdates = futureLessons.map((lesson) => ({
                id: lesson.id,
                newStart: toTashkentTimestamp(lesson.lessonDate, nextStartTime),
                newEnd: toTashkentTimestamp(lesson.lessonDate, nextEndTime),
              }));

              let minNewStart = plannedUpdates[0]!.newStart;
              let maxNewEnd = plannedUpdates[0]!.newEnd;
              for (const item of plannedUpdates) {
                if (item.newStart.getTime() < minNewStart.getTime()) {
                  minNewStart = item.newStart;
                }
                if (item.newEnd.getTime() > maxNewEnd.getTime()) {
                  maxNewEnd = item.newEnd;
                }
              }

              await tx.execute(
                sql`SELECT public.lock_group_lesson_batch(${group.id}::uuid, ${minNewStart.toISOString()}::timestamptz, ${maxNewEnd.toISOString()}::timestamptz)`,
              );

              for (const item of plannedUpdates) {
                await tx
                  .update(lessons)
                  .set({
                    scheduledStartAt: item.newStart,
                    scheduledEndAt: item.newEnd,
                    updatedAt: now,
                  })
                  .where(eq(lessons.id, item.id));
                updatedFutureLessons += 1;
              }
            }
          }

          await writeAuditLog(tx, {
            actorUserId: actor.id,
            actorRole: actor.role,
            actorBranchId: group.branchId,
            action: 'GROUP_UPDATED',
            entityType: 'group',
            entityId: group.id,
            metadata: { ...parsed.data, updatedFutureLessons },
            ipAddress: request.ip,
            requestId: request.id,
          });

          return { group, updatedFutureLessons };
        });

        if (!result) {
          return reply.code(404).send({ error: 'NOT_FOUND', message: 'Guruh topilmadi.' });
        }

        return reply.send(result);
      } catch (err) {
        const pgErr = getPgError(err);
        if (pgErr.code === '23P01' || pgErr.code === '23514') {
          return reply.code(409).send({
            error: pgErr.message?.includes('TEACHER_LESSON_OVERLAP')
              ? 'TEACHER_LESSON_OVERLAP'
              : pgErr.message?.includes('STUDENT_LESSON_OVERLAP')
                ? 'STUDENT_LESSON_OVERLAP'
                : 'SCHEDULE_CONFLICT',
            message: pgErr.message,
          });
        }
        throw err;
      }
    },
  );

  app.post(
    '/api/groups/:id/teacher-assignments',
    { preHandler: [requireRoles('SYSTEM_ADMIN', 'TOP_MANAGER', 'BRANCH_ADMIN')] },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params);
      const parsed = assignTeacherSchema.safeParse(request.body);
      if (!params.success || !parsed.success) {
        return reply.code(400).send({
          error: 'VALIDATION_ERROR',
          details: !parsed.success ? parsed.error.flatten() : undefined,
        });
      }

      const actor = request.authUser!;
      const groupRows = await app.db
        .select()
        .from(groups)
        .where(eq(groups.id, params.data.id))
        .limit(1);
      const group = groupRows[0];
      if (!group) {
        return reply.code(404).send({ error: 'NOT_FOUND' });
      }
      if (actor.role === 'BRANCH_ADMIN' && group.branchId !== actor.branchId) {
        return reply.code(403).send({ error: 'FORBIDDEN' });
      }

      const teacherRows = await app.db
        .select({
          id: users.id,
          role: users.role,
          branchId: users.branchId,
        })
        .from(users)
        .where(eq(users.id, parsed.data.teacherId))
        .limit(1);

      const teacher = teacherRows[0];
      if (!teacher) {
        return reply.code(404).send({ error: 'TEACHER_NOT_FOUND', message: 'O‘qituvchi topilmadi.' });
      }
      if (teacher.role !== 'TEACHER') {
        return reply.code(400).send({
          error: 'INVALID_TEACHER_ROLE',
          message: 'Biriktirilayotgan foydalanuvchi o‘qituvchi bo‘lishi kerak.',
        });
      }
      if (teacher.branchId !== group.branchId) {
        return reply.code(403).send({
          error: 'CROSS_BRANCH_TEACHER_ASSIGNMENT',
          message: 'Boshqa filial o‘qituvchisini guruhga biriktirish taqiqlangan.',
        });
      }

      const effectiveFrom = new Date(parsed.data.effectiveFrom);

      try {
        const assignment = await app.db.transaction(async (tx) => {
          if (parsed.data.closePrevious) {
            await tx
              .update(groupTeacherAssignments)
              .set({ effectiveTo: effectiveFrom })
              .where(
                and(
                  eq(groupTeacherAssignments.groupId, group.id),
                  isNull(groupTeacherAssignments.effectiveTo),
                ),
              );
          }

          const [created] = await tx
            .insert(groupTeacherAssignments)
            .values({
              groupId: group.id,
              teacherId: parsed.data.teacherId,
              effectiveFrom,
            })
            .returning();

          if (!created) throw new Error('Failed to create teacher assignment');

          await writeAuditLog(tx, {
            actorUserId: actor.id,
            actorRole: actor.role,
            actorBranchId: group.branchId,
            action: 'TEACHER_ASSIGNED',
            entityType: 'group_teacher_assignment',
            entityId: created.id,
            metadata: { groupId: group.id, teacherId: created.teacherId },
            ipAddress: request.ip,
            requestId: request.id,
          });

          return created;
        });

        return reply.code(201).send({ assignment });
      } catch (err) {
        const pgErr = getPgError(err);
        if (pgErr.code === '23P01') {
          return reply.code(409).send({
            error: pgErr.message?.includes('TEACHER_LESSON_OVERLAP')
              ? 'TEACHER_LESSON_OVERLAP'
              : 'GROUP_ALREADY_HAS_TEACHER',
            message: pgErr.message,
          });
        }
        if (pgErr.code === '23514' || pgErr.code === '23503') {
          return reply.code(400).send({ error: 'CONSTRAINT_VIOLATION', message: pgErr.message });
        }
        throw err;
      }
    },
  );

  app.patch(
    '/api/groups/:id/teacher-assignments/:assignmentId/close',
    { preHandler: [requireRoles('SYSTEM_ADMIN', 'TOP_MANAGER', 'BRANCH_ADMIN')] },
    async (request, reply) => {
      const params = assignmentParamSchema.safeParse(request.params);
      const parsed = closeIntervalSchema.safeParse(request.body);
      if (!params.success || !parsed.success) {
        return reply.code(400).send({
          error: 'VALIDATION_ERROR',
          details: !parsed.success ? parsed.error.flatten() : undefined,
        });
      }

      const actor = request.authUser!;
      const groupRows = await app.db
        .select()
        .from(groups)
        .where(eq(groups.id, params.data.id))
        .limit(1);
      const group = groupRows[0];
      if (!group) return reply.code(404).send({ error: 'NOT_FOUND' });
      if (actor.role === 'BRANCH_ADMIN' && group.branchId !== actor.branchId) {
        return reply.code(403).send({ error: 'FORBIDDEN' });
      }

      try {
        const updated = await app.db.transaction(async (tx) => {
          const [row] = await tx
            .update(groupTeacherAssignments)
            .set({ effectiveTo: new Date(parsed.data.effectiveTo) })
            .where(
              and(
                eq(groupTeacherAssignments.id, params.data.assignmentId),
                eq(groupTeacherAssignments.groupId, group.id),
              ),
            )
            .returning();

          if (!row) return null;

          await writeAuditLog(tx, {
            actorUserId: actor.id,
            actorRole: actor.role,
            actorBranchId: group.branchId,
            action: 'TEACHER_ASSIGNMENT_CLOSED',
            entityType: 'group_teacher_assignment',
            entityId: row.id,
            metadata: { effectiveTo: row.effectiveTo },
            ipAddress: request.ip,
            requestId: request.id,
          });
          return row;
        });

        if (!updated) return reply.code(404).send({ error: 'NOT_FOUND' });
        return reply.send({ assignment: updated });
      } catch (err) {
        const pgErr = getPgError(err);
        if (pgErr.code === '23514' || pgErr.code === '55000') {
          return reply.code(400).send({ error: 'INVALID_INTERVAL_UPDATE', message: pgErr.message });
        }
        throw err;
      }
    },
  );

  app.post(
    '/api/groups/:id/memberships',
    { preHandler: [requireRoles('SYSTEM_ADMIN', 'TOP_MANAGER', 'BRANCH_ADMIN')] },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params);
      const parsed = enrollStudentSchema.safeParse(request.body);
      if (!params.success || !parsed.success) {
        return reply.code(400).send({
          error: 'VALIDATION_ERROR',
          details: !parsed.success ? parsed.error.flatten() : undefined,
        });
      }

      const actor = request.authUser!;
      const groupRows = await app.db
        .select()
        .from(groups)
        .where(eq(groups.id, params.data.id))
        .limit(1);
      const group = groupRows[0];
      if (!group) return reply.code(404).send({ error: 'NOT_FOUND' });
      if (actor.role === 'BRANCH_ADMIN' && group.branchId !== actor.branchId) {
        return reply.code(403).send({ error: 'FORBIDDEN' });
      }

      const studentRows = await app.db
        .select()
        .from(students)
        .where(eq(students.id, parsed.data.studentId))
        .limit(1);
      const student = studentRows[0];
      if (!student) {
        return reply.code(404).send({ error: 'STUDENT_NOT_FOUND' });
      }
      if (student.branchId !== group.branchId) {
        return reply.code(403).send({
          error: 'CROSS_BRANCH_STUDENT_ENROLLMENT',
          message: 'Boshqa filial o‘quvchisini guruhga qo‘shish taqiqlangan.',
        });
      }

      try {
        const membership = await app.db.transaction(async (tx) => {
          const [created] = await tx
            .insert(groupMemberships)
            .values({
              branchId: group.branchId,
              studentId: parsed.data.studentId,
              groupId: group.id,
              subjectId: group.subjectId,
              effectiveFrom: new Date(parsed.data.effectiveFrom),
            })
            .returning();

          if (!created) throw new Error('Failed to create membership');

          await writeAuditLog(tx, {
            actorUserId: actor.id,
            actorRole: actor.role,
            actorBranchId: group.branchId,
            action: 'MEMBERSHIP_CREATED',
            entityType: 'group_membership',
            entityId: created.id,
            metadata: {
              groupId: group.id,
              studentId: created.studentId,
              subjectId: group.subjectId,
            },
            ipAddress: request.ip,
            requestId: request.id,
          });
          return created;
        });

        return reply.code(201).send({ membership });
      } catch (err) {
        const pgErr = getPgError(err);
        if (pgErr.code === '23P01') {
          return reply.code(409).send({
            error: pgErr.message?.includes('STUDENT_LESSON_OVERLAP')
              ? 'STUDENT_LESSON_OVERLAP'
              : 'SAME_SUBJECT_OVERLAP',
            message: pgErr.message,
          });
        }
        if (pgErr.code === '23503' || pgErr.code === '23514') {
          return reply.code(400).send({
            error: 'MEMBERSHIP_CONSTRAINT_VIOLATION',
            message: pgErr.message,
          });
        }
        throw err;
      }
    },
  );

  app.patch(
    '/api/groups/:id/memberships/:membershipId/close',
    { preHandler: [requireRoles('SYSTEM_ADMIN', 'TOP_MANAGER', 'BRANCH_ADMIN')] },
    async (request, reply) => {
      const params = membershipParamSchema.safeParse(request.params);
      const parsed = closeIntervalSchema.safeParse(request.body);
      if (!params.success || !parsed.success) {
        return reply.code(400).send({
          error: 'VALIDATION_ERROR',
          details: !parsed.success ? parsed.error.flatten() : undefined,
        });
      }

      const actor = request.authUser!;
      const groupRows = await app.db
        .select()
        .from(groups)
        .where(eq(groups.id, params.data.id))
        .limit(1);
      const group = groupRows[0];
      if (!group) return reply.code(404).send({ error: 'NOT_FOUND' });
      if (actor.role === 'BRANCH_ADMIN' && group.branchId !== actor.branchId) {
        return reply.code(403).send({ error: 'FORBIDDEN' });
      }

      try {
        const updated = await app.db.transaction(async (tx) => {
          const [row] = await tx
            .update(groupMemberships)
            .set({ effectiveTo: new Date(parsed.data.effectiveTo) })
            .where(
              and(
                eq(groupMemberships.id, params.data.membershipId),
                eq(groupMemberships.groupId, group.id),
              ),
            )
            .returning();

          if (!row) return null;

          await writeAuditLog(tx, {
            actorUserId: actor.id,
            actorRole: actor.role,
            actorBranchId: group.branchId,
            action: 'MEMBERSHIP_CLOSED',
            entityType: 'group_membership',
            entityId: row.id,
            metadata: { effectiveTo: row.effectiveTo },
            ipAddress: request.ip,
            requestId: request.id,
          });
          return row;
        });

        if (!updated) return reply.code(404).send({ error: 'NOT_FOUND' });
        return reply.send({ membership: updated });
      } catch (err) {
        const pgErr = getPgError(err);
        if (pgErr.code === '23514' || pgErr.code === '55000') {
          return reply.code(400).send({ error: 'INVALID_INTERVAL_UPDATE', message: pgErr.message });
        }
        throw err;
      }
    },
  );
}
