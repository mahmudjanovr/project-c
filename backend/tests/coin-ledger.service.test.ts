import crypto from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CoinLedgerDomainError,
  correctCoins,
  earnCoins,
  type EarnCoinsInput,
} from '../src/modules/coins/coin-ledger.service.js';
import { startPgTestContext, type PgTestContext } from './helpers/pg-test-env.js';

interface Fixture {
  branchAId: string;
  branchBId: string;
  subjectAId: string;
  subjectA2Id: string;
  subjectBId: string;
  groupAId: string;
  groupA2Id: string;
  groupBId: string;
  teacherA1Id: string;
  teacherA2Id: string;
  teacherA3Id: string;
  teacherBId: string;
  inactiveTeacherAId: string;
  branchAdminAId: string;
  systemAdminId: string;
  topManagerId: string;
  studentA1Id: string;
  studentA2Id: string;
  studentA3Id: string;
  studentBId: string;
}

function uniqKey(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

async function createLessonWithAttendance(
  pool: pg.Pool,
  opts: {
    branchId: string;
    groupId: string;
    studentId?: string;
    markerUserId?: string;
    attendanceStatus?: 'PRESENT' | 'ABSENT' | 'LATE' | 'EXCUSED';
    lessonStatus?: 'SCHEDULED' | 'COMPLETED' | 'CANCELLED' | 'RESCHEDULED';
    offsetMinutesAgo: number;
  },
): Promise<{ lessonId: string; attendanceId: string | null }> {
  const uniqueSec = Math.floor(Math.random() * 40) + 5;
  const initialStatus = opts.lessonStatus === 'CANCELLED' ? 'CANCELLED' : 'SCHEDULED';

  const lessonRes = await pool.query<{ id: string }>(
    `WITH ts AS (
       SELECT (now() - ($2 || ' minutes')::interval - ($3 || ' seconds')::interval) AS start_at
     ),
     bounded AS (
       SELECT
         CASE
           WHEN ((start_at + interval '10 seconds') AT TIME ZONE 'Asia/Tashkent')::date
                <> (start_at AT TIME ZONE 'Asia/Tashkent')::date
           THEN start_at - interval '2 minutes'
           ELSE start_at
         END AS s_at
       FROM ts
     )
     INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at, status)
     SELECT
       $1,
       (s_at AT TIME ZONE 'Asia/Tashkent')::date,
       s_at,
       s_at + interval '10 seconds',
       $4::lesson_status
     FROM bounded
     RETURNING id`,
    [opts.groupId, opts.offsetMinutesAgo, uniqueSec, initialStatus],
  );
  const lessonId = lessonRes.rows[0]!.id;

  let attendanceId: string | null = null;
  if (opts.studentId && opts.markerUserId && initialStatus !== 'CANCELLED') {
    const attRes = await pool.query<{ id: string }>(
      `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [
        lessonId,
        opts.groupId,
        opts.branchId,
        opts.studentId,
        opts.attendanceStatus ?? 'PRESENT',
        opts.markerUserId,
      ],
    );
    attendanceId = attRes.rows[0]!.id;
  }

  if (opts.lessonStatus && opts.lessonStatus !== 'SCHEDULED' && opts.lessonStatus !== 'CANCELLED') {
    await pool.query(`UPDATE lessons SET status = $1 WHERE id = $2`, [opts.lessonStatus, lessonId]);
  }

  return { lessonId, attendanceId };
}

describe('Coin Ledger Service (Real PostgreSQL 16)', () => {
  let ctx: PgTestContext;
  let fx: Fixture;
  let lessonOffsetCursor = 120;

  function nextOffsetMinutes(): number {
    lessonOffsetCursor += 3;
    return lessonOffsetCursor;
  }

  beforeAll(async () => {
    ctx = await startPgTestContext();
    ctx.adminPool.on('error', () => undefined);
    ctx.appConn.pool.on('error', () => undefined);
    const { adminPool } = ctx;

    const branchAId = (
      await adminPool.query<{ id: string }>(`INSERT INTO branches (name) VALUES ('Chilonzor') RETURNING id`)
    ).rows[0]!.id;
    const branchBId = (
      await adminPool.query<{ id: string }>(`INSERT INTO branches (name) VALUES ('Yunusobod') RETURNING id`)
    ).rows[0]!.id;

    const subjectAId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO subjects (branch_id, name) VALUES ($1, 'Matematika') RETURNING id`,
        [branchAId],
      )
    ).rows[0]!.id;
    const subjectA2Id = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO subjects (branch_id, name) VALUES ($1, 'Fizika') RETURNING id`,
        [branchAId],
      )
    ).rows[0]!.id;
    const subjectBId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO subjects (branch_id, name) VALUES ($1, 'Matematika') RETURNING id`,
        [branchBId],
      )
    ).rows[0]!.id;

    const groupAId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
         VALUES ($1, $2, 'Math-A1', 'ODD', '09:00', '10:30') RETURNING id`,
        [branchAId, subjectAId],
      )
    ).rows[0]!.id;
    const groupA2Id = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
         VALUES ($1, $2, 'Physics-A2', 'EVEN', '11:00', '12:30') RETURNING id`,
        [branchAId, subjectA2Id],
      )
    ).rows[0]!.id;
    const groupBId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
         VALUES ($1, $2, 'Math-B1', 'EVEN', '09:00', '10:30') RETURNING id`,
        [branchBId, subjectBId],
      )
    ).rows[0]!.id;

    const insertUser = async (
      email: string,
      fullName: string,
      role: string,
      branchId: string | null,
      isActive = true,
    ) => {
      const res = await adminPool.query<{ id: string }>(
        `INSERT INTO users (email, full_name, password_hash, role, branch_id, is_active)
         VALUES ($1, $2, 'argon2id-test-hash', $3::user_role, $4, $5)
         RETURNING id`,
        [email, fullName, role, branchId, isActive],
      );
      return res.rows[0]!.id;
    };

    const teacherA1Id = await insertUser('teacher.a1@educore.uz', 'Teacher A1', 'TEACHER', branchAId);
    const teacherA2Id = await insertUser('teacher.a2@educore.uz', 'Teacher A2', 'TEACHER', branchAId);
    const teacherA3Id = await insertUser('teacher.a3@educore.uz', 'Teacher A3', 'TEACHER', branchAId);
    const teacherBId = await insertUser('teacher.b@educore.uz', 'Teacher B', 'TEACHER', branchBId);
    const inactiveTeacherAId = await insertUser(
      'inactive.teacher@educore.uz',
      'Inactive Teacher',
      'TEACHER',
      branchAId,
      false,
    );
    const branchAdminAId = await insertUser('admin.a@educore.uz', 'Branch Admin A', 'BRANCH_ADMIN', branchAId);
    const systemAdminId = await insertUser('sysadmin@educore.uz', 'System Admin', 'SYSTEM_ADMIN', null);
    const topManagerId = await insertUser('topmgr@educore.uz', 'Top Manager', 'TOP_MANAGER', null);

    const insertStudent = async (branchId: string, fullName: string) =>
      (
        await adminPool.query<{ id: string }>(
          `INSERT INTO students (branch_id, full_name) VALUES ($1, $2) RETURNING id`,
          [branchId, fullName],
        )
      ).rows[0]!.id;

    const studentA1Id = await insertStudent(branchAId, 'Ali Valiyev');
    const studentA2Id = await insertStudent(branchAId, 'Vali Aliyev');
    const studentA3Id = await insertStudent(branchAId, 'Dilnoza Karimova');
    const studentBId = await insertStudent(branchBId, 'Sardor Bekov');

    await adminPool.query(`ALTER TABLE group_memberships DISABLE TRIGGER gm_enforce_rules`);
    try {
      for (const sid of [studentA1Id, studentA2Id, studentA3Id]) {
        await adminPool.query(
          `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
           VALUES ($1, $2, $3, $4, now() - interval '3 days')`,
          [branchAId, sid, groupAId, subjectAId],
        );
      }
      await adminPool.query(
        `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
         VALUES ($1, $2, $3, $4, now() - interval '3 days')`,
        [branchBId, studentBId, groupBId, subjectBId],
      );
    } finally {
      await adminPool.query(`ALTER TABLE group_memberships ENABLE TRIGGER gm_enforce_rules`);
    }

    await adminPool.query(`ALTER TABLE group_teacher_assignments DISABLE TRIGGER gta_enforce_rules`);
    try {
      await adminPool.query(
        `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
         VALUES ($1, $2, now() - interval '3 days')`,
        [groupAId, teacherA1Id],
      );
      await adminPool.query(
        `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
         VALUES ($1, $2, now() - interval '3 days')`,
        [groupA2Id, teacherA2Id],
      );
      await adminPool.query(
        `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
         VALUES ($1, $2, now() - interval '3 days')`,
        [groupBId, teacherBId],
      );
    } finally {
      await adminPool.query(`ALTER TABLE group_teacher_assignments ENABLE TRIGGER gta_enforce_rules`);
    }

    fx = {
      branchAId,
      branchBId,
      subjectAId,
      subjectA2Id,
      subjectBId,
      groupAId,
      groupA2Id,
      groupBId,
      teacherA1Id,
      teacherA2Id,
      teacherA3Id,
      teacherBId,
      inactiveTeacherAId,
      branchAdminAId,
      systemAdminId,
      topManagerId,
      studentA1Id,
      studentA2Id,
      studentA3Id,
      studentBId,
    };
  }, 60_000);

  afterAll(async () => {
    if (ctx) {
      await ctx.cleanup();
    }
  });

  it('1 & 2. creates valid EARN and zero-amount EARN with provenance and audit log', async () => {
    const l1 = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupAId,
      studentId: fx.studentA1Id,
      markerUserId: fx.teacherA1Id,
      attendanceStatus: 'PRESENT',
      offsetMinutesAgo: nextOffsetMinutes(),
    });

    const res = await earnCoins(
      ctx.appConn.db,
      { userId: fx.teacherA1Id, requestId: 'req-1' },
      {
        lessonId: l1.lessonId,
        studentId: fx.studentA1Id,
        amount: 25,
        reason: '  Faol ishtirok  ',
        idempotencyKey: `  ${uniqKey('earn-ok')}  `,
      },
    );

    expect(res.replayed).toBe(false);
    expect(res.effectiveLessonAmount).toBe(25);
    expect(res.entry).toMatchObject({
      entryType: 'EARN',
      branchId: fx.branchAId,
      groupId: fx.groupAId,
      lessonId: l1.lessonId,
      studentId: fx.studentA1Id,
      attendanceId: l1.attendanceId,
      teacherId: fx.teacherA1Id,
      amountDelta: 25,
      parentEntryId: null,
      reason: 'Faol ishtirok',
    });

    const auditCount = await ctx.adminPool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM audit_logs WHERE entity_id = $1 AND action = 'COIN_EARN_CREATED'`,
      [res.entry.id],
    );
    expect(auditCount.rows[0]?.cnt).toBe('1');

    // Zero-amount EARN on ABSENT status
    const lZero = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupAId,
      studentId: fx.studentA2Id,
      markerUserId: fx.teacherA1Id,
      attendanceStatus: 'ABSENT',
      offsetMinutesAgo: nextOffsetMinutes(),
    });

    const zeroRes = await earnCoins(
      ctx.appConn.db,
      { userId: fx.teacherA1Id },
      {
        lessonId: lZero.lessonId,
        studentId: fx.studentA2Id,
        amount: 0,
        idempotencyKey: uniqKey('earn-zero'),
      },
    );

    expect(zeroRes.replayed).toBe(false);
    expect(zeroRes.entry.amountDelta).toBe(0);
    expect(zeroRes.effectiveLessonAmount).toBe(0);
  });

  it('3, 4 & 5. rejects EARN for missing attendance, CANCELLED lesson, and RESCHEDULED lesson', async () => {
    // Missing attendance
    const lNoAtt = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupAId,
      offsetMinutesAgo: nextOffsetMinutes(),
    });

    await expect(
      earnCoins(
        ctx.appConn.db,
        { userId: fx.teacherA1Id },
        {
          lessonId: lNoAtt.lessonId,
          studentId: fx.studentA1Id,
          amount: 10,
          idempotencyKey: uniqKey('no-att'),
        },
      ),
    ).rejects.toMatchObject({ statusCode: 409, errorCode: 'ATTENDANCE_REQUIRED' });

    // CANCELLED lesson
    const lCancelled = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupAId,
      lessonStatus: 'CANCELLED',
      offsetMinutesAgo: nextOffsetMinutes(),
    });

    await expect(
      earnCoins(
        ctx.appConn.db,
        { userId: fx.teacherA1Id },
        {
          lessonId: lCancelled.lessonId,
          studentId: fx.studentA1Id,
          amount: 10,
          idempotencyKey: uniqKey('cancelled'),
        },
      ),
    ).rejects.toMatchObject({ statusCode: 409, errorCode: 'LESSON_STATUS_NOT_ELIGIBLE' });

    // RESCHEDULED lesson (even with attendance)
    const lRescheduled = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupAId,
      studentId: fx.studentA1Id,
      markerUserId: fx.teacherA1Id,
      lessonStatus: 'RESCHEDULED',
      offsetMinutesAgo: nextOffsetMinutes(),
    });

    await expect(
      earnCoins(
        ctx.appConn.db,
        { userId: fx.teacherA1Id },
        {
          lessonId: lRescheduled.lessonId,
          studentId: fx.studentA1Id,
          amount: 10,
          idempotencyKey: uniqKey('rescheduled'),
        },
      ),
    ).rejects.toMatchObject({ statusCode: 409, errorCode: 'LESSON_STATUS_NOT_ELIGIBLE' });
  });

  it('6, 7 & 8. replays identical payload without duplicate audit, returns 409 on payload conflict, and isolates keys across teachers', async () => {
    const l1 = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupAId,
      studentId: fx.studentA1Id,
      markerUserId: fx.teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });
    const sharedKey = uniqKey('idem-key');

    const first = await earnCoins(
      ctx.appConn.db,
      { userId: fx.teacherA1Id },
      {
        lessonId: l1.lessonId,
        studentId: fx.studentA1Id,
        amount: 20,
        reason: 'Yaxshi dars',
        idempotencyKey: sharedKey,
      },
    );
    expect(first.replayed).toBe(false);

    // Same teacher + same key (with whitespace & uppercase UUIDs) + identical canonical payload -> replay
    const replay = await earnCoins(
      ctx.appConn.db,
      { userId: fx.teacherA1Id },
      {
        lessonId: l1.lessonId.toUpperCase(),
        studentId: fx.studentA1Id.toUpperCase(),
        amount: 20,
        reason: '  Yaxshi dars  ',
        idempotencyKey: `  ${sharedKey}  `,
      },
    );
    expect(replay.replayed).toBe(true);
    expect(replay.entry.id).toBe(first.entry.id);
    expect(replay.effectiveLessonAmount).toBe(20);

    // Verify no duplicate ledger rows and no duplicate audit entries
    const counts = await ctx.adminPool.query<{ ledger_cnt: string; audit_cnt: string }>(
      `SELECT
         (SELECT count(*)::text FROM coin_ledger_entries WHERE lesson_id = $1 AND student_id = $2) AS ledger_cnt,
         (SELECT count(*)::text FROM audit_logs WHERE entity_id = $3) AS audit_cnt`,
      [l1.lessonId, fx.studentA1Id, first.entry.id],
    );
    expect(counts.rows[0]).toEqual({ ledger_cnt: '1', audit_cnt: '1' });

    // Same teacher + same key + different payload -> 409 IDEMPOTENCY_CONFLICT
    await expect(
      earnCoins(
        ctx.appConn.db,
        { userId: fx.teacherA1Id },
        {
          lessonId: l1.lessonId,
          studentId: fx.studentA1Id,
          amount: 30,
          reason: 'Yaxshi dars',
          idempotencyKey: sharedKey,
        },
      ),
    ).rejects.toMatchObject({ statusCode: 409, errorCode: 'IDEMPOTENCY_CONFLICT' });

    // Different teacher (teacherB on groupB) + same key -> independent success
    const lB = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchBId,
      groupId: fx.groupBId,
      studentId: fx.studentBId,
      markerUserId: fx.teacherBId,
      offsetMinutesAgo: nextOffsetMinutes(),
    });
    const otherTeacherRes = await earnCoins(
      ctx.appConn.db,
      { userId: fx.teacherBId },
      {
        lessonId: lB.lessonId,
        studentId: fx.studentBId,
        amount: 50,
        idempotencyKey: sharedKey,
      },
    );
    expect(otherTeacherRes.replayed).toBe(false);
    expect(otherTeacherRes.entry.teacherId).toBe(fx.teacherBId);
    expect(otherTeacherRes.entry.id).not.toBe(first.entry.id);
  });

  it('9 & 10. handles concurrent identical requests and concurrent conflicting payloads safely', async () => {
    // 9. Concurrent identical requests -> 1 row, 1 audit entry, identical entry IDs
    const lSame = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupAId,
      studentId: fx.studentA1Id,
      markerUserId: fx.teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });
    const sameKey = uniqKey('conc-same');

    const [r1, r2] = await Promise.all([
      earnCoins(
        ctx.appConn.db,
        { userId: fx.teacherA1Id },
        { lessonId: lSame.lessonId, studentId: fx.studentA1Id, amount: 15, idempotencyKey: sameKey },
      ),
      earnCoins(
        ctx.appConn.db,
        { userId: fx.teacherA1Id },
        { lessonId: lSame.lessonId, studentId: fx.studentA1Id, amount: 15, idempotencyKey: sameKey },
      ),
    ]);

    expect(r1.entry.id).toBe(r2.entry.id);
    expect([r1.replayed, r2.replayed].sort()).toEqual([false, true]);

    const sameRowCount = await ctx.adminPool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM coin_ledger_entries WHERE lesson_id = $1 AND student_id = $2`,
      [lSame.lessonId, fx.studentA1Id],
    );
    expect(sameRowCount.rows[0]?.cnt).toBe('1');

    // 10. Concurrent different payloads with same key -> 1 success, 1 409 IDEMPOTENCY_CONFLICT, 1 persisted row
    const lDiff = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupAId,
      studentId: fx.studentA2Id,
      markerUserId: fx.teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });
    const diffKey = uniqKey('conc-diff');

    const diffResults = await Promise.allSettled([
      earnCoins(
        ctx.appConn.db,
        { userId: fx.teacherA1Id },
        { lessonId: lDiff.lessonId, studentId: fx.studentA2Id, amount: 10, idempotencyKey: diffKey },
      ),
      earnCoins(
        ctx.appConn.db,
        { userId: fx.teacherA1Id },
        { lessonId: lDiff.lessonId, studentId: fx.studentA2Id, amount: 99, idempotencyKey: diffKey },
      ),
    ]);

    const fulfilled = diffResults.filter((r) => r.status === 'fulfilled');
    const rejected = diffResults.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(CoinLedgerDomainError);
    expect(rejected[0]!.reason).toMatchObject({ statusCode: 409, errorCode: 'IDEMPOTENCY_CONFLICT' });

    const diffRowCount = await ctx.adminPool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM coin_ledger_entries WHERE lesson_id = $1 AND student_id = $2`,
      [lDiff.lessonId, fx.studentA2Id],
    );
    expect(diffRowCount.rows[0]?.cnt).toBe('1');
  });

  it('11, 12, 13 & 14. prevents teacherId spoofing and rejects inactive, non-TEACHER, and unassigned actors', async () => {
    const l = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupAId,
      studentId: fx.studentA1Id,
      markerUserId: fx.teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });

    // 11. Client-supplied teacherId in payload is rejected
    await expect(
      earnCoins(
        ctx.appConn.db,
        { userId: fx.teacherA3Id },
        {
          lessonId: l.lessonId,
          studentId: fx.studentA1Id,
          amount: 10,
          idempotencyKey: uniqKey('spoof'),
          teacherId: fx.teacherA1Id,
        } as unknown as EarnCoinsInput,
      ),
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'INVALID_PAYLOAD' });

    // 12. Inactive actor rejected
    await expect(
      earnCoins(
        ctx.appConn.db,
        { userId: fx.inactiveTeacherAId },
        { lessonId: l.lessonId, studentId: fx.studentA1Id, amount: 10, idempotencyKey: uniqKey('inactive') },
      ),
    ).rejects.toMatchObject({ statusCode: 401, errorCode: 'UNAUTHENTICATED' });

    // 13. Non-TEACHER actors rejected
    for (const nonTeacherId of [fx.branchAdminAId, fx.systemAdminId, fx.topManagerId]) {
      await expect(
        earnCoins(
          ctx.appConn.db,
          { userId: nonTeacherId },
          { lessonId: l.lessonId, studentId: fx.studentA1Id, amount: 10, idempotencyKey: uniqKey('non-teacher') },
        ),
      ).rejects.toMatchObject({ statusCode: 403, errorCode: 'FORBIDDEN' });
    }

    // 14. Unassigned teacher (teacherA3) and teacher assigned to another group (teacherA2) rejected
    for (const otherTeacherId of [fx.teacherA3Id, fx.teacherA2Id]) {
      await expect(
        earnCoins(
          ctx.appConn.db,
          { userId: otherTeacherId },
          { lessonId: l.lessonId, studentId: fx.studentA1Id, amount: 10, idempotencyKey: uniqKey('unassigned') },
        ),
      ).rejects.toMatchObject({ statusCode: 403, errorCode: 'FORBIDDEN' });
    }
  });

  it('15, 16, 17 & 18. enforces correction parent, non-negativity, no-correction-of-correction, deadline, and clean rollback', async () => {
    const l = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupAId,
      studentId: fx.studentA1Id,
      markerUserId: fx.teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });

    const earn = await earnCoins(
      ctx.appConn.db,
      { userId: fx.teacherA1Id },
      { lessonId: l.lessonId, studentId: fx.studentA1Id, amount: 10, idempotencyKey: uniqKey('corr-base') },
    );

    // 15. Positive and negative corrections reference original EARN
    const plus = await correctCoins(
      ctx.appConn.db,
      { userId: fx.teacherA1Id },
      {
        lessonId: l.lessonId,
        studentId: fx.studentA1Id,
        amountDelta: 5,
        reason: 'Qo‘shimcha topshiriq',
        idempotencyKey: uniqKey('corr-plus'),
      },
    );
    expect(plus.replayed).toBe(false);
    expect(plus.entry.entryType).toBe('EARN_CORRECTION');
    expect(plus.entry.parentEntryId).toBe(earn.entry.id);
    expect(plus.effectiveLessonAmount).toBe(15);

    // Reduce to exact 0
    const toZero = await correctCoins(
      ctx.appConn.db,
      { userId: fx.teacherA1Id },
      {
        lessonId: l.lessonId,
        studentId: fx.studentA1Id,
        amountDelta: -15,
        idempotencyKey: uniqKey('corr-zero'),
      },
    );
    expect(toZero.effectiveLessonAmount).toBe(0);

    // 16. Correction cannot make total negative (and rolls back cleanly without audit log)
    const auditBefore = await ctx.adminPool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM audit_logs WHERE action = 'COIN_EARN_CORRECTED'`,
    );
    await expect(
      correctCoins(
        ctx.appConn.db,
        { userId: fx.teacherA1Id },
        {
          lessonId: l.lessonId,
          studentId: fx.studentA1Id,
          amountDelta: -1,
          idempotencyKey: uniqKey('corr-neg'),
        },
      ),
    ).rejects.toMatchObject({ statusCode: 409, errorCode: 'NEGATIVE_EFFECTIVE_AMOUNT' });

    const auditAfter = await ctx.adminPool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM audit_logs WHERE action = 'COIN_EARN_CORRECTED'`,
    );
    expect(auditAfter.rows[0]?.cnt).toBe(auditBefore.rows[0]?.cnt);

    // 17. Correction cannot reference another correction
    await expect(
      correctCoins(
        ctx.appConn.db,
        { userId: fx.teacherA1Id },
        {
          lessonId: l.lessonId,
          studentId: fx.studentA1Id,
          amountDelta: 3,
          parentEntryId: plus.entry.id,
          idempotencyKey: uniqKey('corr-of-corr'),
        },
      ),
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'INVALID_PARENT_ENTRY' });

    // 18. Correction after 24-hour deadline is rejected
    const expiredLessonRes = await ctx.adminPool.query<{ id: string }>(
      `WITH t AS (SELECT clock_timestamp() - interval '24 hours' - interval '5 minutes' AS end_at)
       INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at, status)
       SELECT
         $1,
         (end_at AT TIME ZONE 'Asia/Tashkent')::date,
         GREATEST(
           (date_trunc('day', end_at AT TIME ZONE 'Asia/Tashkent') AT TIME ZONE 'Asia/Tashkent'),
           end_at - interval '10 seconds'
         ),
         end_at,
         'COMPLETED'
       FROM t
       RETURNING id`,
      [fx.groupAId],
    );
    const expiredLessonId = expiredLessonRes.rows[0]!.id;

    await ctx.adminPool.query(`ALTER TABLE attendance DISABLE TRIGGER attendance_enforce_rules`);
    let expiredAttId: string;
    try {
      expiredAttId = (
        await ctx.adminPool.query<{ id: string }>(
          `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
           VALUES ($1, $2, $3, $4, 'PRESENT', $5)
           RETURNING id`,
          [expiredLessonId, fx.groupAId, fx.branchAId, fx.studentA3Id, fx.teacherA1Id],
        )
      ).rows[0]!.id;
    } finally {
      await ctx.adminPool.query(`ALTER TABLE attendance ENABLE TRIGGER attendance_enforce_rules`);
    }

    await ctx.adminPool.query(`ALTER TABLE coin_ledger_entries DISABLE TRIGGER coin_ledger_enforce_rules`);
    try {
      await ctx.adminPool.query(
        `INSERT INTO coin_ledger_entries (
           entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
           teacher_id, amount_delta, idempotency_key, request_payload_hash
         ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 10, $7, $8)`,
        [
          fx.branchAId,
          fx.groupAId,
          expiredLessonId,
          fx.studentA3Id,
          expiredAttId,
          fx.teacherA1Id,
          uniqKey('expired-seed'),
          crypto.createHash('sha256').update('expired-seed').digest('hex'),
        ],
      );
    } finally {
      await ctx.adminPool.query(`ALTER TABLE coin_ledger_entries ENABLE TRIGGER coin_ledger_enforce_rules`);
    }

    await expect(
      correctCoins(
        ctx.appConn.db,
        { userId: fx.teacherA1Id },
        {
          lessonId: expiredLessonId,
          studentId: fx.studentA3Id,
          amountDelta: -5,
          idempotencyKey: uniqKey('expired-corr'),
        },
      ),
    ).rejects.toMatchObject({ statusCode: 409, errorCode: 'LESSON_LOCKED' });
  });
});
