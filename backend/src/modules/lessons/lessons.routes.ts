import { and, asc, eq, gt, isNull, lte, notInArray, or, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  groups,
  groupTeacherAssignments,
  lessons,
  type ScheduleDays,
} from '../../db/schema.js';
import { writeAuditLog } from '../audit/audit.service.js';
import { requireAuth, requireRoles } from '../auth/auth.middleware.js';

const dateStringSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const generateLessonsSchema = z
  .object({
    fromDate: dateStringSchema,
    toDate: dateStringSchema,
  })
  .strict();

const createLessonSchema = z
  .object({
    lessonDate: dateStringSchema,
    scheduledStartAt: z.string().datetime({ offset: true }),
    scheduledEndAt: z.string().datetime({ offset: true }),
  })
  .strict();

const updateLessonSchema = z
  .object({
    status: z.enum(['COMPLETED', 'CANCELLED', 'RESCHEDULED']),
    replacement: z
      .object({
        lessonDate: dateStringSchema,
        scheduledStartAt: z.string().datetime({ offset: true }),
        scheduledEndAt: z.string().datetime({ offset: true }),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.status === 'RESCHEDULED' && !data.replacement) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['replacement'],
        message: 'Dars ko‘chirilganda yangi dars vaqti (replacement) kiritilishi shart.',
      });
    }
    if (data.status !== 'RESCHEDULED' && data.replacement !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['replacement'],
        message: 'replacement faqat RESCHEDULED holati uchun yuborilishi mumkin.',
      });
    }
  });

const idParamSchema = z.object({ id: z.string().uuid() });

function getPgError(err: unknown): { code?: string; message?: string } {
  if (typeof err === 'object' && err !== null) {
    return err as { code?: string; message?: string };
  }
  return {};
}

function getScheduleDates(
  fromDate: string,
  toDate: string,
  scheduleDays: ScheduleDays,
): string[] {
  const allowedDays = scheduleDays === 'ODD' ? new Set([1, 3, 5]) : new Set([2, 4, 6]);
  const dates: string[] = [];
  const cursor = new Date(`${fromDate}T00:00:00Z`);
  const end = new Date(`${toDate}T00:00:00Z`);

  if (cursor > end) return [];

  while (cursor <= end) {
    const dayOfWeek = cursor.getUTCDay(); // 0=Sun, 1=Mon..6=Sat
    if (allowedDays.has(dayOfWeek)) {
      dates.push(cursor.toISOString().slice(0, 10));
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}

function toTashkentTimestamp(dateStr: string, timeStr: string): Date {
  const hhmmss = timeStr.length === 5 ? `${timeStr}:00` : timeStr;
  return new Date(`${dateStr}T${hhmmss}+05:00`);
}

export async function registerLessonRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/groups/:id/lessons', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = idParamSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'VALIDATION_ERROR' });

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

    if (actor.role === 'TEACHER') {
      if (group.branchId !== actor.branchId) {
        return reply.code(403).send({ error: 'FORBIDDEN' });
      }
      const now = new Date();
      const assigned = await app.db
        .select({ id: groupTeacherAssignments.id })
        .from(groupTeacherAssignments)
        .where(
          and(
            eq(groupTeacherAssignments.groupId, group.id),
            eq(groupTeacherAssignments.teacherId, actor.id),
            lte(groupTeacherAssignments.effectiveFrom, now),
            or(
              isNull(groupTeacherAssignments.effectiveTo),
              gt(groupTeacherAssignments.effectiveTo, now),
            ),
          ),
        )
        .limit(1);
      if (assigned.length === 0) {
        return reply.code(403).send({ error: 'FORBIDDEN' });
      }
    }

    const items = await app.db
      .select()
      .from(lessons)
      .where(eq(lessons.groupId, group.id))
      .orderBy(asc(lessons.scheduledStartAt));

    return reply.send({ items });
  });

  app.post(
    '/api/groups/:id/lessons/generate',
    { preHandler: [requireRoles('SYSTEM_ADMIN', 'TOP_MANAGER', 'BRANCH_ADMIN')] },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params);
      const parsed = generateLessonsSchema.safeParse(request.body);
      if (!params.success || !parsed.success) {
        return reply.code(400).send({ error: 'VALIDATION_ERROR' });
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
        const createdLessons = await app.db.transaction(async (tx) => {
          await tx.execute(
            sql`SELECT pg_advisory_xact_lock(1003, hashtext(${group.id}::text))`,
          );

          const freshGroupRows = await tx
            .select()
            .from(groups)
            .where(eq(groups.id, group.id))
            .limit(1);
          const currentGroup = freshGroupRows[0];
          if (!currentGroup) {
            return null;
          }

          const targetDates = getScheduleDates(
            parsed.data.fromDate,
            parsed.data.toDate,
            currentGroup.scheduleDays,
          );

          const existingActive = await tx
            .select({ lessonDate: lessons.lessonDate })
            .from(lessons)
            .where(
              and(
                eq(lessons.groupId, currentGroup.id),
                notInArray(lessons.status, ['CANCELLED', 'RESCHEDULED']),
              ),
            );
          const existingSet = new Set(existingActive.map((l) => l.lessonDate));

          const plannedLessons = targetDates
            .filter((dateStr) => !existingSet.has(dateStr))
            .map((dateStr) => ({
              dateStr,
              startAt: toTashkentTimestamp(dateStr, currentGroup.startTime),
              endAt: toTashkentTimestamp(dateStr, currentGroup.endTime),
            }));

          const inserted = [];
          if (plannedLessons.length > 0) {
            let minStart = plannedLessons[0]!.startAt;
            let maxEnd = plannedLessons[0]!.endAt;
            for (const item of plannedLessons) {
              if (item.startAt.getTime() < minStart.getTime()) {
                minStart = item.startAt;
              }
              if (item.endAt.getTime() > maxEnd.getTime()) {
                maxEnd = item.endAt;
              }
            }

            await tx.execute(
              sql`SELECT public.lock_group_lesson_batch(${currentGroup.id}::uuid, ${minStart.toISOString()}::timestamptz, ${maxEnd.toISOString()}::timestamptz)`,
            );

            for (const item of plannedLessons) {
              const [row] = await tx
                .insert(lessons)
                .values({
                  groupId: currentGroup.id,
                  lessonDate: item.dateStr,
                  scheduledStartAt: item.startAt,
                  scheduledEndAt: item.endAt,
                })
                .returning();
              if (row) inserted.push(row);
            }
          }

          await writeAuditLog(tx, {
            actorUserId: actor.id,
            actorRole: actor.role,
            actorBranchId: currentGroup.branchId,
            action: 'LESSONS_GENERATED',
            entityType: 'group',
            entityId: currentGroup.id,
            metadata: {
              fromDate: parsed.data.fromDate,
              toDate: parsed.data.toDate,
              count: inserted.length,
            },
            ipAddress: request.ip,
            requestId: request.id,
          });

          return inserted;
        });

        if (createdLessons === null) {
          return reply.code(404).send({ error: 'NOT_FOUND' });
        }

        return reply.code(201).send({ items: createdLessons });
      } catch (err) {
        const pgErr = getPgError(err);
        if (pgErr.code === '23P01') {
          return reply.code(409).send({
            error: pgErr.message?.includes('TEACHER_LESSON_OVERLAP')
              ? 'TEACHER_LESSON_OVERLAP'
              : pgErr.message?.includes('STUDENT_LESSON_OVERLAP')
                ? 'STUDENT_LESSON_OVERLAP'
                : 'GROUP_LESSON_OVERLAP',
            message: pgErr.message,
          });
        }
        throw err;
      }
    },
  );

  app.post(
    '/api/groups/:id/lessons',
    { preHandler: [requireRoles('SYSTEM_ADMIN', 'TOP_MANAGER', 'BRANCH_ADMIN')] },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params);
      const parsed = createLessonSchema.safeParse(request.body);
      if (!params.success || !parsed.success) {
        return reply.code(400).send({ error: 'VALIDATION_ERROR' });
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
        const lesson = await app.db.transaction(async (tx) => {
          const [created] = await tx
            .insert(lessons)
            .values({
              groupId: group.id,
              lessonDate: parsed.data.lessonDate,
              scheduledStartAt: new Date(parsed.data.scheduledStartAt),
              scheduledEndAt: new Date(parsed.data.scheduledEndAt),
            })
            .returning();
          if (!created) throw new Error('Failed to create lesson');

          await writeAuditLog(tx, {
            actorUserId: actor.id,
            actorRole: actor.role,
            actorBranchId: group.branchId,
            action: 'LESSON_CREATED',
            entityType: 'lesson',
            entityId: created.id,
            metadata: { groupId: group.id, lessonDate: created.lessonDate },
            ipAddress: request.ip,
            requestId: request.id,
          });
          return created;
        });

        return reply.code(201).send({ lesson });
      } catch (err) {
        const pgErr = getPgError(err);
        if (pgErr.code === '23P01') {
          return reply.code(409).send({
            error: pgErr.message?.includes('TEACHER_LESSON_OVERLAP')
              ? 'TEACHER_LESSON_OVERLAP'
              : pgErr.message?.includes('STUDENT_LESSON_OVERLAP')
                ? 'STUDENT_LESSON_OVERLAP'
                : 'GROUP_LESSON_OVERLAP',
            message: pgErr.message,
          });
        }
        if (pgErr.code === '23514') {
          return reply.code(400).send({ error: 'CONSTRAINT_VIOLATION', message: pgErr.message });
        }
        throw err;
      }
    },
  );

  app.patch(
    '/api/lessons/:id',
    { preHandler: [requireRoles('SYSTEM_ADMIN', 'TOP_MANAGER', 'BRANCH_ADMIN')] },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params);
      const parsed = updateLessonSchema.safeParse(request.body);
      if (!params.success || !parsed.success) {
        return reply.code(400).send({
          error: 'VALIDATION_ERROR',
          details: !parsed.success ? parsed.error.flatten() : undefined,
        });
      }

      const actor = request.authUser!;
      const existingRows = await app.db
        .select({
          lesson: lessons,
          branchId: groups.branchId,
        })
        .from(lessons)
        .innerJoin(groups, eq(lessons.groupId, groups.id))
        .where(eq(lessons.id, params.data.id))
        .limit(1);

      const found = existingRows[0];
      if (!found) return reply.code(404).send({ error: 'NOT_FOUND' });

      if (actor.role === 'BRANCH_ADMIN' && found.branchId !== actor.branchId) {
        return reply.code(403).send({ error: 'FORBIDDEN' });
      }

      try {
        const result = await app.db.transaction(async (tx) => {
          await tx.execute(
            sql`SELECT pg_advisory_xact_lock(1003, hashtext(${found.lesson.groupId}::text))`,
          );

          const [updated] = await tx
            .update(lessons)
            .set({
              status: parsed.data.status,
              updatedAt: new Date(),
            })
            .where(eq(lessons.id, found.lesson.id))
            .returning();

          if (!updated) throw new Error('Failed to update lesson');

          let replacementLesson = null;
          if (parsed.data.status === 'RESCHEDULED' && parsed.data.replacement) {
            const [rep] = await tx
              .insert(lessons)
              .values({
                groupId: found.lesson.groupId,
                lessonDate: parsed.data.replacement.lessonDate,
                scheduledStartAt: new Date(parsed.data.replacement.scheduledStartAt),
                scheduledEndAt: new Date(parsed.data.replacement.scheduledEndAt),
                rescheduledFromLessonId: found.lesson.id,
              })
              .returning();
            replacementLesson = rep ?? null;
          }

          await writeAuditLog(tx, {
            actorUserId: actor.id,
            actorRole: actor.role,
            actorBranchId: found.branchId,
            action: 'LESSON_STATUS_UPDATED',
            entityType: 'lesson',
            entityId: updated.id,
            metadata: {
              previousStatus: found.lesson.status,
              nextStatus: updated.status,
              replacementLessonId: replacementLesson?.id ?? null,
            },
            ipAddress: request.ip,
            requestId: request.id,
          });

          return { lesson: updated, replacementLesson };
        });

        return reply.send(result);
      } catch (err) {
        const pgErr = getPgError(err);
        if (pgErr.code === '55000') {
          return reply.code(409).send({
            error: 'LESSON_LOCKED_OR_FINAL',
            message: 'Dars holati yakuniy yoki tahrirlash muddati tugagan.',
          });
        }
        if (pgErr.code === '23P01') {
          return reply.code(409).send({
            error: 'LESSON_OVERLAP',
            message: 'Yangi dars vaqti mavjud dars bilan ustma-ust tushmoqda.',
          });
        }
        if (pgErr.code === '23514') {
          return reply.code(400).send({
            error: 'INVALID_REPLACEMENT_TIME',
            message: 'Yangi dars boshlanish va tugash vaqti yoki sanasi noto‘g‘ri.',
          });
        }
        throw err;
      }
    },
  );
}
