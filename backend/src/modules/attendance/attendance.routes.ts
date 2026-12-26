import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  attendance,
  ATTENDANCE_STATUSES,
  groupMemberships,
  groups,
  groupTeacherAssignments,
  lessons,
  users,
  type Attendance,
  type AttendanceStatus,
} from '../../db/schema.js';
import { writeAuditLog } from '../audit/audit.service.js';
import { requireAuth, requireRoles } from '../auth/auth.middleware.js';

const idParamSchema = z.object({
  id: z
    .string()
    .uuid()
    .transform((value) => value.toLowerCase()),
});

const attendanceEntrySchema = z
  .object({
    studentId: z
      .string()
      .uuid()
      .transform((value) => value.toLowerCase()),
    status: z.enum(ATTENDANCE_STATUSES),
  })
  .strict();

const putAttendanceSchema = z
  .object({
    entries: z.array(attendanceEntrySchema).min(1).max(200),
  })
  .strict()
  .superRefine((data, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < data.entries.length; i += 1) {
      const studentId = data.entries[i]!.studentId;
      if (seen.has(studentId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['entries', i, 'studentId'],
          message: 'Bir xil o‘quvchi takroran yuborilishi mumkin emas.',
        });
      }
      seen.add(studentId);
    }
  });

export interface AttendanceSummary {
  totalEligible: number;
  markedCount: number;
  unmarkedCount: number;
  presentCount: number;
  lateCount: number;
  absentCount: number;
  excusedCount: number;
  attendancePercentage: number | null;
}

function computeAttendanceSummary(
  totalEligible: number,
  statuses: Array<AttendanceStatus | null>,
): AttendanceSummary {
  let presentCount = 0;
  let lateCount = 0;
  let absentCount = 0;
  let excusedCount = 0;

  for (const status of statuses) {
    if (status === 'PRESENT') presentCount += 1;
    else if (status === 'LATE') lateCount += 1;
    else if (status === 'ABSENT') absentCount += 1;
    else if (status === 'EXCUSED') excusedCount += 1;
  }

  const markedCount = presentCount + lateCount + absentCount + excusedCount;
  const unmarkedCount = totalEligible - markedCount;
  const denominator = presentCount + lateCount + absentCount;
  const attendancePercentage =
    denominator === 0
      ? null
      : Math.round(((presentCount + lateCount) / denominator) * 10000) / 100;

  return {
    totalEligible,
    markedCount,
    unmarkedCount,
    presentCount,
    lateCount,
    absentCount,
    excusedCount,
    attendancePercentage,
  };
}

function getPgError(err: unknown): { code?: string; message?: string } {
  if (typeof err === 'object' && err !== null) {
    return err as { code?: string; message?: string };
  }
  return {};
}

class AttendanceDomainError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly errorCode: string,
    message: string,
  ) {
    super(message);
  }
}

export async function registerAttendanceRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/api/lessons/:id/attendance',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params);
      if (!params.success) {
        return reply.code(400).send({
          error: 'VALIDATION_ERROR',
          message: 'Dars identifikatori noto‘g‘ri.',
        });
      }

      const actor = request.authUser!;

      const lessonRows = await app.db
        .select({
          lessonId: lessons.id,
          groupId: lessons.groupId,
          groupName: groups.name,
          branchId: groups.branchId,
          lessonDate: lessons.lessonDate,
          scheduledStartAt: lessons.scheduledStartAt,
          scheduledEndAt: lessons.scheduledEndAt,
          status: lessons.status,
          lockDeadline: sql<Date | string>`(${lessons.scheduledEndAt} + INTERVAL '24 hours')`,
          isWindowOpen: sql<boolean>`(${lessons.status} NOT IN ('CANCELLED', 'RESCHEDULED') AND now() >= ${lessons.scheduledStartAt} AND now() < ${lessons.scheduledEndAt} + INTERVAL '24 hours')`,
        })
        .from(lessons)
        .innerJoin(groups, eq(lessons.groupId, groups.id))
        .where(eq(lessons.id, params.data.id))
        .limit(1);

      const found = lessonRows[0];
      if (!found) {
        return reply.code(404).send({
          error: 'NOT_FOUND',
          message: 'Dars topilmadi.',
        });
      }

      if (actor.role === 'BRANCH_ADMIN') {
        if (found.branchId !== actor.branchId) {
          return reply.code(403).send({
            error: 'FORBIDDEN',
            message: 'Boshqa filial davomat ma’lumotlariga kirish taqiqlangan.',
          });
        }
      } else if (actor.role === 'TEACHER') {
        if (found.branchId !== actor.branchId) {
          return reply.code(403).send({
            error: 'FORBIDDEN',
            message: 'Boshqa filial davomat ma’lumotlariga kirish taqiqlangan.',
          });
        }

        const assigned = await app.db
          .select({ id: groupTeacherAssignments.id })
          .from(groupTeacherAssignments)
          .where(
            and(
              eq(groupTeacherAssignments.groupId, found.groupId),
              eq(groupTeacherAssignments.teacherId, actor.id),
              sql`${groupTeacherAssignments.effectiveFrom} <= now()`,
              or(
                isNull(groupTeacherAssignments.effectiveTo),
                sql`${groupTeacherAssignments.effectiveTo} > now()`,
              ),
            ),
          )
          .limit(1);

        if (assigned.length === 0) {
          return reply.code(403).send({
            error: 'FORBIDDEN',
            message: 'Siz ushbu guruhga faol biriktirilmagansiz.',
          });
        }
      }

      const eligibleResult = await app.db.execute<{
        student_id: string;
        full_name: string;
        phone: string | null;
        is_active: boolean;
        attendance_id: string | null;
        status: AttendanceStatus | null;
        marked_by_user_id: string | null;
        created_at: Date | string | null;
        updated_at: Date | string | null;
      }>(sql`
        WITH target_lesson AS (
          SELECT id, group_id, scheduled_start_at, scheduled_end_at
          FROM lessons
          WHERE id = ${found.lessonId}::uuid
        ),
        eligible_students AS (
          SELECT DISTINCT gm.student_id
          FROM target_lesson tl
          JOIN group_memberships gm
            ON gm.group_id = tl.group_id
           AND gm.branch_id = ${found.branchId}::uuid
          WHERE tstzrange(gm.effective_from, COALESCE(gm.effective_to, 'infinity'::timestamptz), '[)')
                && tstzrange(tl.scheduled_start_at, tl.scheduled_end_at, '[)')
        )
        SELECT
          s.id AS student_id,
          s.full_name,
          s.phone,
          s.is_active,
          a.id AS attendance_id,
          a.status,
          a.marked_by_user_id,
          a.created_at,
          a.updated_at
        FROM eligible_students es
        JOIN students s ON s.id = es.student_id
        LEFT JOIN attendance a
          ON a.lesson_id = ${found.lessonId}::uuid
         AND a.student_id = s.id
        ORDER BY s.full_name ASC, s.id ASC
      `);

      const lockDeadline = new Date(found.lockDeadline);
      const isWindowOpen = Boolean(found.isWindowOpen);
      const isEditable =
        isWindowOpen && (actor.role === 'BRANCH_ADMIN' || actor.role === 'TEACHER');

      const items = eligibleResult.rows.map((row) => ({
        studentId: row.student_id,
        fullName: row.full_name,
        phone: row.phone,
        isActive: row.is_active,
        status: row.status ?? null,
        attendance: row.attendance_id
          ? {
              id: row.attendance_id,
              status: row.status!,
              markedByUserId: row.marked_by_user_id!,
              createdAt: row.created_at ? new Date(row.created_at) : null,
              updatedAt: row.updated_at ? new Date(row.updated_at) : null,
            }
          : null,
      }));

      const summary = computeAttendanceSummary(
        items.length,
        items.map((item) => item.status),
      );

      return reply.send({
        lesson: {
          id: found.lessonId,
          groupId: found.groupId,
          groupName: found.groupName,
          branchId: found.branchId,
          lessonDate: found.lessonDate,
          scheduledStartAt: found.scheduledStartAt,
          scheduledEndAt: found.scheduledEndAt,
          status: found.status,
        },
        isWindowOpen,
        isEditable,
        lockDeadline,
        summary,
        items,
      });
    },
  );

  app.put(
    '/api/lessons/:id/attendance',
    { preHandler: [requireRoles('BRANCH_ADMIN', 'TEACHER')] },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params);
      const parsed = putAttendanceSchema.safeParse(request.body);
      if (!params.success || !parsed.success) {
        return reply.code(400).send({
          error: 'VALIDATION_ERROR',
          message: 'Davomat ma’lumotlari noto‘g‘ri kiritildi.',
          details: !parsed.success ? parsed.error.flatten() : undefined,
        });
      }

      const actor = request.authUser!;

      // Minimum initial lookup to identify the group for advisory lock 1003
      const initialRows = await app.db
        .select({
          id: lessons.id,
          groupId: lessons.groupId,
        })
        .from(lessons)
        .where(eq(lessons.id, params.data.id))
        .limit(1);

      const initial = initialRows[0];
      if (!initial) {
        return reply.code(404).send({
          error: 'NOT_FOUND',
          message: 'Dars topilmadi.',
        });
      }

      const sortedEntries = [...parsed.data.entries].sort((a, b) =>
        a.studentId < b.studentId ? -1 : a.studentId > b.studentId ? 1 : 0,
      );
      const studentIds = sortedEntries.map((e) => e.studentId);

      try {
        const result = await app.db.transaction(async (tx) => {
          // Strict advisory-lock DAG: 1003(group_id) -> 1002(student_id)
          await tx.execute(
            sql`SELECT pg_advisory_xact_lock(1003, hashtext(${initial.groupId}::text))`,
          );

          // Re-read lesson, group, and exact SQL window flags inside transaction under lock 1003
          const currentRows = await tx
            .select({
              lessonId: lessons.id,
              groupId: lessons.groupId,
              branchId: groups.branchId,
              status: lessons.status,
              isBeforeStart: sql<boolean>`(now() < ${lessons.scheduledStartAt})`,
              isLocked: sql<boolean>`(now() >= ${lessons.scheduledEndAt} + INTERVAL '24 hours')`,
            })
            .from(lessons)
            .innerJoin(groups, eq(lessons.groupId, groups.id))
            .where(eq(lessons.id, initial.id))
            .limit(1);

          const current = currentRows[0];
          if (!current) {
            throw new AttendanceDomainError(404, 'NOT_FOUND', 'Dars topilmadi.');
          }

          // Revalidate actor role, active status, and branch inside transaction
          const actorRows = await tx
            .select({
              id: users.id,
              role: users.role,
              branchId: users.branchId,
              isActive: users.isActive,
            })
            .from(users)
            .where(eq(users.id, actor.id))
            .limit(1);

          const freshActor = actorRows[0];
          if (!freshActor || !freshActor.isActive) {
            throw new AttendanceDomainError(
              401,
              'UNAUTHENTICATED',
              'Sessiya yaroqsiz yoki foydalanuvchi nofaol.',
            );
          }

          if (freshActor.role !== 'BRANCH_ADMIN' && freshActor.role !== 'TEACHER') {
            throw new AttendanceDomainError(
              403,
              'FORBIDDEN',
              'Bu amal uchun ruxsatingiz yo‘q.',
            );
          }

          if (freshActor.branchId !== current.branchId) {
            throw new AttendanceDomainError(
              403,
              'FORBIDDEN',
              'Boshqa filial davomatini kiritish taqiqlangan.',
            );
          }

          if (freshActor.role === 'TEACHER') {
            const activeAssignment = await tx
              .select({ id: groupTeacherAssignments.id })
              .from(groupTeacherAssignments)
              .where(
                and(
                  eq(groupTeacherAssignments.groupId, current.groupId),
                  eq(groupTeacherAssignments.teacherId, freshActor.id),
                  sql`${groupTeacherAssignments.effectiveFrom} <= now()`,
                  or(
                    isNull(groupTeacherAssignments.effectiveTo),
                    sql`${groupTeacherAssignments.effectiveTo} > now()`,
                  ),
                ),
              )
              .limit(1);

            if (activeAssignment.length === 0) {
              throw new AttendanceDomainError(
                403,
                'FORBIDDEN',
                'Siz ushbu guruhga faol biriktirilmagansiz.',
              );
            }
          }

          // Revalidate lesson status and attendance time window using exact PostgreSQL timestamps
          if (current.status === 'CANCELLED' || current.status === 'RESCHEDULED') {
            throw new AttendanceDomainError(
              409,
              'LESSON_NOT_ATTENDABLE',
              'Bekor qilingan yoki ko‘chirilgan dars uchun davomat kiritib bo‘lmaydi.',
            );
          }

          if (current.isBeforeStart) {
            throw new AttendanceDomainError(
              409,
              'ATTENDANCE_WINDOW_NOT_OPEN',
              'Dars boshlanishidan oldin davomat kiritib bo‘lmaydi.',
            );
          }

          if (current.isLocked) {
            throw new AttendanceDomainError(
              409,
              'ATTENDANCE_LOCKED',
              'Davomatni tahrirlash muddati (24 soat) tugagan.',
            );
          }

          // Validate all submitted students against historical lesson membership eligibility
          const eligibleRows = await tx
            .selectDistinct({ studentId: groupMemberships.studentId })
            .from(groupMemberships)
            .innerJoin(lessons, eq(lessons.id, current.lessonId))
            .where(
              and(
                eq(groupMemberships.groupId, current.groupId),
                eq(groupMemberships.branchId, current.branchId),
                inArray(groupMemberships.studentId, studentIds),
                sql`tstzrange(${groupMemberships.effectiveFrom}, COALESCE(${groupMemberships.effectiveTo}, 'infinity'::timestamptz), '[)') && tstzrange(${lessons.scheduledStartAt}, ${lessons.scheduledEndAt}, '[)')`,
              ),
            );

          const eligibleSet = new Set(eligibleRows.map((r) => r.studentId));
          if (eligibleSet.size !== studentIds.length) {
            throw new AttendanceDomainError(
              422,
              'STUDENT_NOT_ENROLLED_FOR_LESSON',
              'Tanlangan o‘quvchi ushbu dars davrida guruh a’zosi emas.',
            );
          }

          // Acquire 1002(student_id) advisory locks in ascending UUID order
          for (const studentId of studentIds) {
            await tx.execute(
              sql`SELECT pg_advisory_xact_lock(1002, hashtext(${studentId}::text))`,
            );
          }

          // Lock relevant existing attendance rows in canonical student_id order
          const existingRows = await tx
            .select()
            .from(attendance)
            .where(
              and(
                eq(attendance.lessonId, current.lessonId),
                inArray(attendance.studentId, studentIds),
              ),
            )
            .orderBy(asc(attendance.studentId))
            .for('update');

          const existingByStudent = new Map<string, Attendance>(
            existingRows.map((row) => [row.studentId, row]),
          );

          const savedItems: Attendance[] = [];
          let recordedCount = 0;
          let updatedCount = 0;
          let unchangedCount = 0;

          for (const entry of sortedEntries) {
            const existing = existingByStudent.get(entry.studentId);

            if (!existing) {
              const [inserted] = await tx
                .insert(attendance)
                .values({
                  lessonId: current.lessonId,
                  groupId: current.groupId,
                  branchId: current.branchId,
                  studentId: entry.studentId,
                  status: entry.status,
                  markedByUserId: freshActor.id,
                })
                .returning();

              if (!inserted) {
                throw new Error('Failed to insert attendance record');
              }

              await writeAuditLog(tx, {
                actorUserId: freshActor.id,
                actorRole: freshActor.role,
                actorBranchId: current.branchId,
                action: 'ATTENDANCE_RECORDED',
                entityType: 'attendance',
                entityId: inserted.id,
                metadata: {
                  lessonId: current.lessonId,
                  groupId: current.groupId,
                  studentId: inserted.studentId,
                  status: inserted.status,
                },
                ipAddress: request.ip,
                requestId: request.id,
              });

              savedItems.push(inserted);
              recordedCount += 1;
              continue;
            }

            if (existing.status === entry.status) {
              // True no-op: do not issue UPDATE and do not write an audit event
              savedItems.push(existing);
              unchangedCount += 1;
              continue;
            }

            const [updated] = await tx
              .update(attendance)
              .set({
                status: entry.status,
                markedByUserId: freshActor.id,
                updatedAt: sql`now()`,
              })
              .where(eq(attendance.id, existing.id))
              .returning();

            if (!updated) {
              throw new Error('Failed to update attendance record');
            }

            await writeAuditLog(tx, {
              actorUserId: freshActor.id,
              actorRole: freshActor.role,
              actorBranchId: current.branchId,
              action: 'ATTENDANCE_UPDATED',
              entityType: 'attendance',
              entityId: updated.id,
              metadata: {
                lessonId: current.lessonId,
                groupId: current.groupId,
                studentId: updated.studentId,
                previousStatus: existing.status,
                nextStatus: updated.status,
              },
              ipAddress: request.ip,
              requestId: request.id,
            });

            savedItems.push(updated);
            updatedCount += 1;
          }

          return {
            lessonId: current.lessonId,
            recordedCount,
            updatedCount,
            unchangedCount,
            items: savedItems,
          };
        });

        return reply.send(result);
      } catch (err) {
        if (err instanceof AttendanceDomainError) {
          return reply.code(err.statusCode).send({
            error: err.errorCode,
            message: err.message,
          });
        }

        const pgErr = getPgError(err);
        if (pgErr.code === '55000') {
          return reply.code(409).send({
            error: 'ATTENDANCE_LOCKED',
            message: 'Davomatni tahrirlash muddati tugagan yoki yozuv o‘zgartirib bo‘lmaydi.',
          });
        }
        if (pgErr.code === '23514') {
          const msg = pgErr.message ?? '';
          if (msg.includes('STUDENT_NOT_ENROLLED_FOR_LESSON')) {
            return reply.code(422).send({
              error: 'STUDENT_NOT_ENROLLED_FOR_LESSON',
              message: 'Tanlangan o‘quvchi ushbu dars davrida guruh a’zosi emas.',
            });
          }
          if (msg.includes('before lesson start')) {
            return reply.code(409).send({
              error: 'ATTENDANCE_WINDOW_NOT_OPEN',
              message: 'Dars boshlanishidan oldin davomat kiritib bo‘lmaydi.',
            });
          }
          if (msg.includes('CANCELLED') || msg.includes('RESCHEDULED')) {
            return reply.code(409).send({
              error: 'LESSON_NOT_ATTENDABLE',
              message: 'Bekor qilingan yoki ko‘chirilgan dars uchun davomat kiritib bo‘lmaydi.',
            });
          }
          if (
            msg.includes('CROSS_BRANCH_ATTENDANCE_MARKER') ||
            msg.includes('Only TEACHER or BRANCH_ADMIN') ||
            msg.includes('ATTENDANCE_MARKER_INACTIVE_OR_MISSING')
          ) {
            return reply.code(403).send({
              error: 'FORBIDDEN',
              message: 'Bu amal uchun ruxsatingiz yo‘q.',
            });
          }
          return reply.code(400).send({
            error: 'VALIDATION_ERROR',
            message: 'Davomat ma’lumotlari talablarga mos kelmadi.',
          });
        }
        if (pgErr.code === '23505') {
          return reply.code(409).send({
            error: 'ATTENDANCE_CONFLICT',
            message: 'Davomat yozuvida ziddiyat yuz berdi.',
          });
        }
        if (pgErr.code === '23503') {
          return reply.code(422).send({
            error: 'STUDENT_NOT_ENROLLED_FOR_LESSON',
            message: 'O‘quvchi yoki dars ma’lumoti topilmadi.',
          });
        }
        throw err;
      }
    },
  );
}
