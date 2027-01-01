import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { DbClient } from '../../db/client.js';
import {
  attendance,
  coinLedgerEntries,
  groups,
  groupTeacherAssignments,
  lessons,
  users,
  type CoinLedgerEntry,
} from '../../db/schema.js';
import { writeAuditLog } from '../audit/audit.service.js';
import {
  CoinLedgerIdempotencyError,
  computeCoinLedgerPayloadHash,
  validateIdempotencyKey,
} from './coin-ledger.idempotency.js';

export class CoinLedgerDomainError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly errorCode: string,
    message: string,
  ) {
    super(message);
    this.name = 'CoinLedgerDomainError';
  }
}

export interface CoinLedgerActorContext {
  userId: string;
  ipAddress?: string | null;
  requestId?: string | null;
}

export interface EarnCoinsInput {
  lessonId: string;
  studentId: string;
  amount: number;
  reason?: string | null;
  idempotencyKey: unknown;
}

export interface CorrectCoinsInput {
  lessonId: string;
  studentId: string;
  amountDelta: number;
  parentEntryId?: string;
  reason?: string | null;
  idempotencyKey: unknown;
}

export interface CoinLedgerOperationResult {
  entry: CoinLedgerEntry;
  effectiveLessonAmount: number;
  replayed: boolean;
}

const uuidSchema = z
  .string()
  .trim()
  .uuid()
  .transform((value) => value.toLowerCase());

interface PgErrorShape {
  code?: string;
  message?: string;
  constraint?: string;
  cause?: PgErrorShape;
}

function extractPgError(err: unknown): PgErrorShape {
  if (typeof err !== 'object' || err === null) {
    return {};
  }
  const top = err as PgErrorShape;
  if (top.code) {
    return top;
  }
  if (top.cause && typeof top.cause === 'object') {
    return top.cause;
  }
  return top;
}

function mapPgErrorToDomainError(err: unknown): never {
  if (err instanceof CoinLedgerDomainError) {
    throw err;
  }

  const pgErr = extractPgError(err);
  const code = pgErr.code;
  const message = pgErr.message ?? '';
  const constraint = pgErr.constraint ?? '';

  if (code === '55000' && /Coin ledger is locked at scheduled_end_at \+ 24 hours/i.test(message)) {
    throw new CoinLedgerDomainError(
      409,
      'LESSON_LOCKED',
      'Dars tugaganidan 24 soat o‘tgani sababli coin kiritish yoki tahrirlash yopilgan.',
    );
  }

  if (code === '23514') {
    if (/Coin EARN is not permitted for (CANCELLED|RESCHEDULED) lesson/i.test(message)) {
      throw new CoinLedgerDomainError(
        409,
        'LESSON_STATUS_NOT_ELIGIBLE',
        'Bekor qilingan yoki ko‘chirilgan dars uchun coin berib bo‘lmaydi.',
      );
    }
    if (/COIN_LEDGER_ATTENDANCE_REQUIRED/i.test(message)) {
      throw new CoinLedgerDomainError(
        409,
        'ATTENDANCE_REQUIRED',
        'Coin berish uchun avval o‘quvchining davomat yozuvi kiritilgan bo‘lishi kerak.',
      );
    }
    if (
      /COIN_LEDGER_TEACHER_NOT_ASSIGNED_TO_GROUP|CROSS_BRANCH_COIN_LEDGER_TEACHER|Only TEACHER may issue coin EARN entries/i.test(
        message,
      )
    ) {
      throw new CoinLedgerDomainError(
        403,
        'FORBIDDEN',
        'Siz ushbu guruh uchun coin kiritish huquqiga ega emassiz.',
      );
    }
    if (/COIN_LEDGER_TEACHER_INACTIVE_OR_MISSING/i.test(message)) {
      throw new CoinLedgerDomainError(
        401,
        'UNAUTHENTICATED',
        'Sessiya yaroqsiz yoki foydalanuvchi nofaol.',
      );
    }
    if (/Correction must reference an original EARN entry/i.test(message)) {
      throw new CoinLedgerDomainError(
        400,
        'INVALID_PARENT_ENTRY',
        'Tuzatish yozuvi faqat asl EARN yozuviga bog‘lanishi mumkin.',
      );
    }
    if (/COIN_LEDGER_PARENT_NOT_FOUND/i.test(message)) {
      throw new CoinLedgerDomainError(
        404,
        'EARN_ENTRY_NOT_FOUND',
        'Asl EARN yozuvi topilmadi.',
      );
    }
    if (/Effective EARN amount cannot become negative/i.test(message)) {
      throw new CoinLedgerDomainError(
        409,
        'NEGATIVE_EFFECTIVE_AMOUNT',
        'Tuzatish natijasida umumiy coin miqdori manfiy bo‘lib qolishi mumkin emas.',
      );
    }
  }

  if (code === '23505') {
    if (
      constraint === 'coin_ledger_one_earn_per_lesson_student' ||
      /coin_ledger_one_earn_per_lesson_student/i.test(message)
    ) {
      throw new CoinLedgerDomainError(
        409,
        'EARN_ALREADY_EXISTS',
        'Ushbu dars va o‘quvchi uchun EARN yozuvi allaqachon mavjud.',
      );
    }
    if (
      constraint === 'coin_ledger_teacher_idempotency_unique' ||
      /coin_ledger_teacher_idempotency_unique/i.test(message)
    ) {
      throw new CoinLedgerDomainError(
        409,
        'IDEMPOTENCY_CONFLICT',
        'Idempotency key boshqa so‘rov ma’lumotlari bilan allaqachon ishlatilgan.',
      );
    }
  }

  throw err;
}

function normalizeOptionalReason(reason: string | null | undefined): string | null {
  if (reason === null || reason === undefined) {
    return null;
  }
  const trimmed = reason.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function assertNoClientSuppliedActorFields(input: object): void {
  const record = input as Record<string, unknown>;
  if ('teacherId' in record || 'teacher_id' in record || 'branchId' in record || 'branch_id' in record) {
    throw new CoinLedgerDomainError(
      400,
      'INVALID_PAYLOAD',
      'Actor va filial identifikatorlari mijoz tomonidan yuborilishi mumkin emas.',
    );
  }
}

async function computeEffectiveLessonAmount(
  tx: DbClient,
  lessonId: string,
  studentId: string,
): Promise<number> {
  const rows = await tx
    .select({
      total: sql<string>`COALESCE(SUM(${coinLedgerEntries.amountDelta}), 0)::text`,
    })
    .from(coinLedgerEntries)
    .where(
      and(
        eq(coinLedgerEntries.lessonId, lessonId),
        eq(coinLedgerEntries.studentId, studentId),
      ),
    );
  return Number(rows[0]?.total ?? '0');
}

async function resolveIdempotencyCollision(
  tx: DbClient,
  teacherId: string,
  idempotencyKey: string,
  expectedPayloadHash: string,
): Promise<CoinLedgerOperationResult | null> {
  const existingRows = await tx
    .select()
    .from(coinLedgerEntries)
    .where(
      and(
        eq(coinLedgerEntries.teacherId, teacherId),
        eq(coinLedgerEntries.idempotencyKey, idempotencyKey),
      ),
    )
    .limit(1);

  const existing = existingRows[0];
  if (!existing) {
    return null;
  }

  if (existing.requestPayloadHash !== expectedPayloadHash) {
    throw new CoinLedgerDomainError(
      409,
      'IDEMPOTENCY_CONFLICT',
      'Idempotency key boshqa so‘rov ma’lumotlari bilan allaqachon ishlatilgan.',
    );
  }

  const effectiveLessonAmount = await computeEffectiveLessonAmount(
    tx,
    existing.lessonId,
    existing.studentId,
  );
  return {
    entry: existing,
    effectiveLessonAmount,
    replayed: true,
  };
}

interface VerifiedContext {
  freshActor: {
    id: string;
    role: 'TEACHER';
    branchId: string;
  };
  lesson: {
    id: string;
    groupId: string;
    branchId: string;
    status: string;
    isLocked: boolean;
  };
  attendanceId: string;
}

async function lockAndVerifyOperationContext(
  tx: DbClient,
  actorUserId: string,
  lessonId: string,
  studentId: string,
  groupId: string,
): Promise<VerifiedContext> {
  // Preserve strict advisory-lock DAG: 1003(group_id) -> 1001(teacher_id) -> 1002(student_id)
  await tx.execute(sql`SELECT pg_advisory_xact_lock(1003, hashtext(${groupId}::text))`);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(1001, hashtext(${actorUserId}::text))`);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(1002, hashtext(${studentId}::text))`);

  // Revalidate authenticated actor from DB inside transaction under locks
  const actorRows = await tx
    .select({
      id: users.id,
      role: users.role,
      branchId: users.branchId,
      isActive: users.isActive,
    })
    .from(users)
    .where(eq(users.id, actorUserId))
    .limit(1);

  const freshActor = actorRows[0];
  if (!freshActor || !freshActor.isActive) {
    throw new CoinLedgerDomainError(
      401,
      'UNAUTHENTICATED',
      'Sessiya yaroqsiz yoki foydalanuvchi nofaol.',
    );
  }

  if (freshActor.role !== 'TEACHER' || !freshActor.branchId) {
    throw new CoinLedgerDomainError(
      403,
      'FORBIDDEN',
      'Faqat faol o‘qituvchi coin kiritishi mumkin.',
    );
  }

  // Re-read lesson & group inside transaction under lock 1003 using wall-clock deadline
  const lessonRows = await tx
    .select({
      id: lessons.id,
      groupId: lessons.groupId,
      branchId: groups.branchId,
      status: lessons.status,
      isLocked: sql<boolean>`(clock_timestamp() >= ${lessons.scheduledEndAt} + INTERVAL '24 hours')`,
    })
    .from(lessons)
    .innerJoin(groups, eq(lessons.groupId, groups.id))
    .where(eq(lessons.id, lessonId))
    .limit(1);

  const lesson = lessonRows[0];
  if (!lesson) {
    throw new CoinLedgerDomainError(404, 'LESSON_NOT_FOUND', 'Dars topilmadi.');
  }

  if (freshActor.branchId !== lesson.branchId) {
    throw new CoinLedgerDomainError(
      403,
      'FORBIDDEN',
      'Boshqa filial darsi uchun coin kiritish taqiqlangan.',
    );
  }

  // Verify active teacher-group assignment at current wall-clock time (consistent with H2 trigger)
  const assignmentRows = await tx
    .select({ id: groupTeacherAssignments.id })
    .from(groupTeacherAssignments)
    .where(
      and(
        eq(groupTeacherAssignments.groupId, lesson.groupId),
        eq(groupTeacherAssignments.teacherId, freshActor.id),
        sql`${groupTeacherAssignments.effectiveFrom} <= clock_timestamp()`,
        or(
          isNull(groupTeacherAssignments.effectiveTo),
          sql`${groupTeacherAssignments.effectiveTo} > clock_timestamp()`,
        ),
      ),
    )
    .limit(1);

  if (assignmentRows.length === 0) {
    throw new CoinLedgerDomainError(
      403,
      'FORBIDDEN',
      'Siz ushbu guruhga faol biriktirilmagansiz.',
    );
  }

  // Check lesson status and wall-clock deadline (DB trigger remains authoritative)
  if (lesson.status === 'CANCELLED' || lesson.status === 'RESCHEDULED') {
    throw new CoinLedgerDomainError(
      409,
      'LESSON_STATUS_NOT_ELIGIBLE',
      'Bekor qilingan yoki ko‘chirilgan dars uchun coin berib bo‘lmaydi.',
    );
  }

  if (lesson.isLocked) {
    throw new CoinLedgerDomainError(
      409,
      'LESSON_LOCKED',
      'Dars tugaganidan 24 soat o‘tgani sababli coin kiritish yoki tahrirlash yopilgan.',
    );
  }

  // Verify existing attendance record for exact (lesson, student, group, branch)
  const attendanceRows = await tx
    .select({ id: attendance.id })
    .from(attendance)
    .where(
      and(
        eq(attendance.lessonId, lesson.id),
        eq(attendance.studentId, studentId),
        eq(attendance.groupId, lesson.groupId),
        eq(attendance.branchId, lesson.branchId),
      ),
    )
    .limit(1);

  const att = attendanceRows[0];
  if (!att) {
    throw new CoinLedgerDomainError(
      409,
      'ATTENDANCE_REQUIRED',
      'Coin berish uchun avval o‘quvchining davomat yozuvi kiritilgan bo‘lishi kerak.',
    );
  }

  return {
    freshActor: {
      id: freshActor.id,
      role: 'TEACHER',
      branchId: freshActor.branchId,
    },
    lesson,
    attendanceId: att.id,
  };
}

export async function earnCoins(
  db: DbClient,
  actor: CoinLedgerActorContext,
  input: EarnCoinsInput,
): Promise<CoinLedgerOperationResult> {
  assertNoClientSuppliedActorFields(input);

  const actorUserIdParsed = uuidSchema.safeParse(actor.userId);
  if (!actorUserIdParsed.success) {
    throw new CoinLedgerDomainError(401, 'UNAUTHENTICATED', 'Yaroqsiz autentifikatsiya identifikatori.');
  }
  const actorUserId = actorUserIdParsed.data;

  let normalizedKey: string;
  let payloadHash: string;
  let lessonId: string;
  let studentId: string;
  let reason: string | null;

  try {
    normalizedKey = validateIdempotencyKey(input.idempotencyKey);
    const parsedLesson = uuidSchema.safeParse(input.lessonId);
    const parsedStudent = uuidSchema.safeParse(input.studentId);
    if (!parsedLesson.success || !parsedStudent.success) {
      throw new CoinLedgerDomainError(400, 'INVALID_PAYLOAD', 'Dars yoki o‘quvchi identifikatori noto‘g‘ri.');
    }
    lessonId = parsedLesson.data;
    studentId = parsedStudent.data;
    reason = normalizeOptionalReason(input.reason);
    payloadHash = computeCoinLedgerPayloadHash({
      entryType: 'EARN',
      lessonId,
      studentId,
      amount: input.amount,
      reason,
    });
  } catch (err) {
    if (err instanceof CoinLedgerIdempotencyError) {
      throw new CoinLedgerDomainError(400, err.code, err.message);
    }
    throw err;
  }

  // Initial lookup to determine group_id for advisory lock 1003
  const initialLessonRows = await db
    .select({ groupId: lessons.groupId })
    .from(lessons)
    .where(eq(lessons.id, lessonId))
    .limit(1);

  const initialLesson = initialLessonRows[0];
  if (!initialLesson) {
    throw new CoinLedgerDomainError(404, 'LESSON_NOT_FOUND', 'Dars topilmadi.');
  }

  try {
    return await db.transaction(async (tx) => {
      const txDb = tx as unknown as DbClient;

      // Acquire locks in strict DAG order 1003 -> 1001 -> 1002 and check idempotency after actor auth
      await tx.execute(sql`SELECT pg_advisory_xact_lock(1003, hashtext(${initialLesson.groupId}::text))`);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(1001, hashtext(${actorUserId}::text))`);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(1002, hashtext(${studentId}::text))`);

      // Revalidate actor before any idempotency replay or write
      const actorCheckRows = await tx
        .select({ id: users.id, role: users.role, isActive: users.isActive })
        .from(users)
        .where(eq(users.id, actorUserId))
        .limit(1);
      const actorCheck = actorCheckRows[0];
      if (!actorCheck || !actorCheck.isActive) {
        throw new CoinLedgerDomainError(
          401,
          'UNAUTHENTICATED',
          'Sessiya yaroqsiz yoki foydalanuvchi nofaol.',
        );
      }
      if (actorCheck.role !== 'TEACHER') {
        throw new CoinLedgerDomainError(
          403,
          'FORBIDDEN',
          'Faqat faol o‘qituvchi coin kiritishi mumkin.',
        );
      }

      // Check existing (teacher_id, idempotency_key) before insert
      const preConflict = await resolveIdempotencyCollision(
        txDb,
        actorCheck.id,
        normalizedKey,
        payloadHash,
      );
      if (preConflict) {
        return preConflict;
      }

      // Full transactional verification (re-entrant locks in identical 1003 -> 1001 -> 1002 order)
      const ctx = await lockAndVerifyOperationContext(
        txDb,
        actorCheck.id,
        lessonId,
        studentId,
        initialLesson.groupId,
      );

      // Atomic insert with transaction-safe ON CONFLICT DO NOTHING on (teacher_id, idempotency_key)
      const insertedRows = await tx
        .insert(coinLedgerEntries)
        .values({
          entryType: 'EARN',
          branchId: ctx.lesson.branchId,
          groupId: ctx.lesson.groupId,
          lessonId: ctx.lesson.id,
          studentId,
          attendanceId: ctx.attendanceId,
          teacherId: ctx.freshActor.id,
          amountDelta: input.amount,
          parentEntryId: null,
          idempotencyKey: normalizedKey,
          requestPayloadHash: payloadHash,
          reason,
        })
        .onConflictDoNothing({
          target: [coinLedgerEntries.teacherId, coinLedgerEntries.idempotencyKey],
        })
        .returning();

      const inserted = insertedRows[0];
      if (!inserted) {
        const postConflict = await resolveIdempotencyCollision(
          txDb,
          ctx.freshActor.id,
          normalizedKey,
          payloadHash,
        );
        if (postConflict) {
          return postConflict;
        }
        throw new CoinLedgerDomainError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'Idempotency key boshqa so‘rov ma’lumotlari bilan allaqachon ishlatilgan.',
        );
      }

      const effectiveLessonAmount = await computeEffectiveLessonAmount(txDb, ctx.lesson.id, studentId);

      await writeAuditLog(txDb, {
        actorUserId: ctx.freshActor.id,
        actorRole: ctx.freshActor.role,
        actorBranchId: ctx.freshActor.branchId,
        action: 'COIN_EARN_CREATED',
        entityType: 'coin_ledger_entry',
        entityId: inserted.id,
        metadata: {
          entryType: inserted.entryType,
          branchId: inserted.branchId,
          groupId: inserted.groupId,
          lessonId: inserted.lessonId,
          studentId: inserted.studentId,
          attendanceId: inserted.attendanceId,
          amountDelta: inserted.amountDelta,
          effectiveLessonAmount,
          reason: inserted.reason,
        },
        ipAddress: actor.ipAddress ?? null,
        requestId: actor.requestId ?? null,
      });

      return {
        entry: inserted,
        effectiveLessonAmount,
        replayed: false,
      };
    });
  } catch (err) {
    mapPgErrorToDomainError(err);
  }
}

export async function correctCoins(
  db: DbClient,
  actor: CoinLedgerActorContext,
  input: CorrectCoinsInput,
): Promise<CoinLedgerOperationResult> {
  assertNoClientSuppliedActorFields(input);

  const actorUserIdParsed = uuidSchema.safeParse(actor.userId);
  if (!actorUserIdParsed.success) {
    throw new CoinLedgerDomainError(401, 'UNAUTHENTICATED', 'Yaroqsiz autentifikatsiya identifikatori.');
  }
  const actorUserId = actorUserIdParsed.data;

  let normalizedKey: string;
  let payloadHash: string;
  let lessonId: string;
  let studentId: string;
  let explicitParentEntryId: string | undefined;
  let reason: string | null;

  try {
    normalizedKey = validateIdempotencyKey(input.idempotencyKey);
    const parsedLesson = uuidSchema.safeParse(input.lessonId);
    const parsedStudent = uuidSchema.safeParse(input.studentId);
    if (!parsedLesson.success || !parsedStudent.success) {
      throw new CoinLedgerDomainError(400, 'INVALID_PAYLOAD', 'Dars yoki o‘quvchi identifikatori noto‘g‘ri.');
    }
    lessonId = parsedLesson.data;
    studentId = parsedStudent.data;

    if (input.parentEntryId !== undefined) {
      const parsedParent = uuidSchema.safeParse(input.parentEntryId);
      if (!parsedParent.success) {
        throw new CoinLedgerDomainError(400, 'INVALID_PARENT_ENTRY', 'Asl EARN yozuvi identifikatori noto‘g‘ri.');
      }
      explicitParentEntryId = parsedParent.data;
    }

    reason = normalizeOptionalReason(input.reason);
    payloadHash = computeCoinLedgerPayloadHash({
      entryType: 'EARN_CORRECTION',
      lessonId,
      studentId,
      amountDelta: input.amountDelta,
      reason,
    });
  } catch (err) {
    if (err instanceof CoinLedgerIdempotencyError) {
      throw new CoinLedgerDomainError(400, err.code, err.message);
    }
    throw err;
  }

  const initialLessonRows = await db
    .select({ groupId: lessons.groupId })
    .from(lessons)
    .where(eq(lessons.id, lessonId))
    .limit(1);

  const initialLesson = initialLessonRows[0];
  if (!initialLesson) {
    throw new CoinLedgerDomainError(404, 'LESSON_NOT_FOUND', 'Dars topilmadi.');
  }

  try {
    return await db.transaction(async (tx) => {
      const txDb = tx as unknown as DbClient;

      // Acquire locks in strict DAG order 1003 -> 1001 -> 1002
      await tx.execute(sql`SELECT pg_advisory_xact_lock(1003, hashtext(${initialLesson.groupId}::text))`);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(1001, hashtext(${actorUserId}::text))`);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(1002, hashtext(${studentId}::text))`);

      const actorCheckRows = await tx
        .select({ id: users.id, role: users.role, isActive: users.isActive })
        .from(users)
        .where(eq(users.id, actorUserId))
        .limit(1);
      const actorCheck = actorCheckRows[0];
      if (!actorCheck || !actorCheck.isActive) {
        throw new CoinLedgerDomainError(
          401,
          'UNAUTHENTICATED',
          'Sessiya yaroqsiz yoki foydalanuvchi nofaol.',
        );
      }
      if (actorCheck.role !== 'TEACHER') {
        throw new CoinLedgerDomainError(
          403,
          'FORBIDDEN',
          'Faqat faol o‘qituvchi coin tahrirlashi mumkin.',
        );
      }

      // Check existing (teacher_id, idempotency_key) before insert
      const preConflict = await resolveIdempotencyCollision(
        txDb,
        actorCheck.id,
        normalizedKey,
        payloadHash,
      );
      if (preConflict) {
        return preConflict;
      }

      const ctx = await lockAndVerifyOperationContext(
        txDb,
        actorCheck.id,
        lessonId,
        studentId,
        initialLesson.groupId,
      );

      // Resolve and validate original EARN entry
      let parentEntry: CoinLedgerEntry | undefined;
      if (explicitParentEntryId) {
        const parentRows = await tx
          .select()
          .from(coinLedgerEntries)
          .where(eq(coinLedgerEntries.id, explicitParentEntryId))
          .limit(1);
        parentEntry = parentRows[0];
        if (!parentEntry) {
          throw new CoinLedgerDomainError(404, 'EARN_ENTRY_NOT_FOUND', 'Asl EARN yozuvi topilmadi.');
        }
        if (parentEntry.entryType !== 'EARN') {
          throw new CoinLedgerDomainError(
            400,
            'INVALID_PARENT_ENTRY',
            'Tuzatish yozuvi faqat asl EARN yozuviga bog‘lanishi mumkin.',
          );
        }
        if (
          parentEntry.branchId !== ctx.lesson.branchId ||
          parentEntry.groupId !== ctx.lesson.groupId ||
          parentEntry.lessonId !== ctx.lesson.id ||
          parentEntry.studentId !== studentId ||
          parentEntry.attendanceId !== ctx.attendanceId
        ) {
          throw new CoinLedgerDomainError(
            400,
            'INVALID_PARENT_ENTRY',
            'Asl EARN yozuvi dars, guruh yoki o‘quvchi ma’lumotlariga mos kelmaydi.',
          );
        }
      } else {
        const parentRows = await tx
          .select()
          .from(coinLedgerEntries)
          .where(
            and(
              eq(coinLedgerEntries.lessonId, ctx.lesson.id),
              eq(coinLedgerEntries.studentId, studentId),
              eq(coinLedgerEntries.entryType, 'EARN'),
            ),
          )
          .limit(1);
        parentEntry = parentRows[0];
        if (!parentEntry) {
          throw new CoinLedgerDomainError(404, 'EARN_ENTRY_NOT_FOUND', 'Asl EARN yozuvi topilmadi.');
        }
      }

      // Check resulting effective amount >= 0 (DB trigger enforces this authoritatively as well)
      const currentEffective = await computeEffectiveLessonAmount(txDb, ctx.lesson.id, studentId);
      if (currentEffective + input.amountDelta < 0) {
        throw new CoinLedgerDomainError(
          409,
          'NEGATIVE_EFFECTIVE_AMOUNT',
          'Tuzatish natijasida umumiy coin miqdori manfiy bo‘lib qolishi mumkin emas.',
        );
      }

      const insertedRows = await tx
        .insert(coinLedgerEntries)
        .values({
          entryType: 'EARN_CORRECTION',
          branchId: parentEntry.branchId,
          groupId: parentEntry.groupId,
          lessonId: parentEntry.lessonId,
          studentId: parentEntry.studentId,
          attendanceId: parentEntry.attendanceId,
          teacherId: ctx.freshActor.id,
          amountDelta: input.amountDelta,
          parentEntryId: parentEntry.id,
          idempotencyKey: normalizedKey,
          requestPayloadHash: payloadHash,
          reason,
        })
        .onConflictDoNothing({
          target: [coinLedgerEntries.teacherId, coinLedgerEntries.idempotencyKey],
        })
        .returning();

      const inserted = insertedRows[0];
      if (!inserted) {
        const postConflict = await resolveIdempotencyCollision(
          txDb,
          ctx.freshActor.id,
          normalizedKey,
          payloadHash,
        );
        if (postConflict) {
          return postConflict;
        }
        throw new CoinLedgerDomainError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'Idempotency key boshqa so‘rov ma’lumotlari bilan allaqachon ishlatilgan.',
        );
      }

      const effectiveLessonAmount = await computeEffectiveLessonAmount(txDb, ctx.lesson.id, studentId);

      await writeAuditLog(txDb, {
        actorUserId: ctx.freshActor.id,
        actorRole: ctx.freshActor.role,
        actorBranchId: ctx.freshActor.branchId,
        action: 'COIN_EARN_CORRECTED',
        entityType: 'coin_ledger_entry',
        entityId: inserted.id,
        metadata: {
          entryType: inserted.entryType,
          parentEntryId: inserted.parentEntryId,
          branchId: inserted.branchId,
          groupId: inserted.groupId,
          lessonId: inserted.lessonId,
          studentId: inserted.studentId,
          attendanceId: inserted.attendanceId,
          amountDelta: inserted.amountDelta,
          effectiveLessonAmount,
          reason: inserted.reason,
        },
        ipAddress: actor.ipAddress ?? null,
        requestId: actor.requestId ?? null,
      });

      return {
        entry: inserted,
        effectiveLessonAmount,
        replayed: false,
      };
    });
  } catch (err) {
    mapPgErrorToDomainError(err);
  }
}
