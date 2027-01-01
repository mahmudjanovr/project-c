import crypto from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
  branchAdminAId: string;
  systemAdminId: string;
  topManagerId: string;
  inactiveTeacherAId: string;
  studentA1Id: string;
  studentA2Id: string;
  studentA3Id: string;
  studentA4Id: string;
  studentBId: string;
}

function sha256(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function uniqKey(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

async function createLessonWithAttendance(
  pool: pg.Pool,
  opts: {
    branchId: string;
    groupId: string;
    studentId: string;
    markerUserId: string;
    attendanceStatus?: 'PRESENT' | 'ABSENT' | 'LATE' | 'EXCUSED';
    lessonStatus?: 'SCHEDULED' | 'COMPLETED' | 'CANCELLED' | 'RESCHEDULED';
    offsetMinutesAgo?: number;
  },
): Promise<{ lessonId: string; attendanceId: string }> {
  const offsetMin = opts.offsetMinutesAgo ?? 60;
  // Build a non-overlapping 1-minute lesson in the recent past on the same Asia/Tashkent date.
  // Use a unique second offset per call to avoid lessons_no_group_overlap collisions.
  const uniqueSec = Math.floor(Math.random() * 40) + 5;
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
       'SCHEDULED'
     FROM bounded
     RETURNING id`,
    [opts.groupId, offsetMin, uniqueSec],
  );
  const lessonId = lessonRes.rows[0]!.id;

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
  const attendanceId = attRes.rows[0]!.id;

  if (opts.lessonStatus && opts.lessonStatus !== 'SCHEDULED') {
    await pool.query(`UPDATE lessons SET status = $1 WHERE id = $2`, [opts.lessonStatus, lessonId]);
  }

  return { lessonId, attendanceId };
}

describe('Coin Ledger Database Foundation (Migration 0013)', () => {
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

    const branchA = await adminPool.query<{ id: string }>(
      `INSERT INTO branches (name) VALUES ('Chilonzor') RETURNING id`,
    );
    const branchB = await adminPool.query<{ id: string }>(
      `INSERT INTO branches (name) VALUES ('Yunusobod') RETURNING id`,
    );
    const branchAId = branchA.rows[0]!.id;
    const branchBId = branchB.rows[0]!.id;

    const subjectA = await adminPool.query<{ id: string }>(
      `INSERT INTO subjects (branch_id, name) VALUES ($1, 'Matematika') RETURNING id`,
      [branchAId],
    );
    const subjectA2 = await adminPool.query<{ id: string }>(
      `INSERT INTO subjects (branch_id, name) VALUES ($1, 'Fizika') RETURNING id`,
      [branchAId],
    );
    const subjectB = await adminPool.query<{ id: string }>(
      `INSERT INTO subjects (branch_id, name) VALUES ($1, 'Matematika') RETURNING id`,
      [branchBId],
    );
    const subjectAId = subjectA.rows[0]!.id;
    const subjectA2Id = subjectA2.rows[0]!.id;
    const subjectBId = subjectB.rows[0]!.id;

    const groupA = await adminPool.query<{ id: string }>(
      `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
       VALUES ($1, $2, 'Math-A1', 'ODD', '09:00', '10:30') RETURNING id`,
      [branchAId, subjectAId],
    );
    const groupA2 = await adminPool.query<{ id: string }>(
      `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
       VALUES ($1, $2, 'Physics-A2', 'EVEN', '11:00', '12:30') RETURNING id`,
      [branchAId, subjectA2Id],
    );
    const groupB = await adminPool.query<{ id: string }>(
      `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
       VALUES ($1, $2, 'Math-B1', 'EVEN', '09:00', '10:30') RETURNING id`,
      [branchBId, subjectBId],
    );
    const groupAId = groupA.rows[0]!.id;
    const groupA2Id = groupA2.rows[0]!.id;
    const groupBId = groupB.rows[0]!.id;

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
    const branchAdminAId = await insertUser('admin.a@educore.uz', 'Branch Admin A', 'BRANCH_ADMIN', branchAId);
    const systemAdminId = await insertUser('sysadmin@educore.uz', 'System Admin', 'SYSTEM_ADMIN', null);
    const topManagerId = await insertUser('topmgr@educore.uz', 'Top Manager', 'TOP_MANAGER', null);
    const inactiveTeacherAId = await insertUser(
      'inactive.teacher@educore.uz',
      'Inactive Teacher',
      'TEACHER',
      branchAId,
      false,
    );

    const insertStudent = async (branchId: string, fullName: string) => {
      const res = await adminPool.query<{ id: string }>(
        `INSERT INTO students (branch_id, full_name) VALUES ($1, $2) RETURNING id`,
        [branchId, fullName],
      );
      return res.rows[0]!.id;
    };

    const studentA1Id = await insertStudent(branchAId, 'Ali Valiyev');
    const studentA2Id = await insertStudent(branchAId, 'Vali Aliyev');
    const studentA3Id = await insertStudent(branchAId, 'Dilnoza Karimova');
    const studentA4Id = await insertStudent(branchAId, 'Jasur Tursunov');
    const studentBId = await insertStudent(branchBId, 'Sardor Bekov');

    // Enroll students with effective_from at start of yesterday (bypass backdating trigger only for test setup)
    await adminPool.query(`ALTER TABLE group_memberships DISABLE TRIGGER gm_enforce_rules`);
    try {
      for (const sid of [studentA1Id, studentA2Id, studentA3Id, studentA4Id]) {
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

    // Assign active teachers to their groups (teacherA1 -> groupA, teacherA2 -> groupA2, teacherB -> groupB; teacherA3 unassigned)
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
      branchAdminAId,
      systemAdminId,
      topManagerId,
      inactiveTeacherAId,
      studentA1Id,
      studentA2Id,
      studentA3Id,
      studentA4Id,
      studentBId,
    };
  }, 60_000);

  afterAll(async () => {
    if (ctx) {
      await ctx.cleanup();
    }
  });

  it('1. inserts a valid EARN entry and computes balance via SUM per (student, group)', async () => {
    const { lessonId, attendanceId } = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupAId,
      studentId: fx.studentA1Id,
      markerUserId: fx.teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });

    const key = uniqKey('valid-earn');
    const hash = sha256(JSON.stringify({ lessonId, studentId: fx.studentA1Id, amount: 25 }));

    const inserted = await ctx.appConn.pool.query<{
      id: string;
      entry_type: string;
      amount_delta: number;
      branch_id: string;
      group_id: string;
      parent_entry_id: string | null;
    }>(
      `INSERT INTO coin_ledger_entries (
         entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
         teacher_id, amount_delta, idempotency_key, request_payload_hash, reason
       )
       VALUES ('EARN', $1, $2, $3, $4, $5, $6, 25, $7, $8, 'Faol ishtirok')
       RETURNING id, entry_type, amount_delta, branch_id, group_id, parent_entry_id`,
      [fx.branchAId, fx.groupAId, lessonId, fx.studentA1Id, attendanceId, fx.teacherA1Id, key, hash],
    );

    expect(inserted.rows[0]).toMatchObject({
      entry_type: 'EARN',
      amount_delta: 25,
      branch_id: fx.branchAId,
      group_id: fx.groupAId,
      parent_entry_id: null,
    });

    const balanceRes = await ctx.appConn.pool.query<{ total: string }>(
      `SELECT COALESCE(SUM(amount_delta), 0)::text AS total
         FROM coin_ledger_entries
        WHERE lesson_id = $1 AND student_id = $2`,
      [lessonId, fx.studentA1Id],
    );
    expect(balanceRes.rows[0]?.total).toBe('25');
  });

  it('2. rejects mismatched branch/group/student/lesson provenance and invalid actors', async () => {
    const { lessonId: lessonA, attendanceId: attA } = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupAId,
      studentId: fx.studentA1Id,
      markerUserId: fx.teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });

    const baseInsert = `
      INSERT INTO coin_ledger_entries (
        entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
        teacher_id, amount_delta, idempotency_key, request_payload_hash
      ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 10, $7, $8)
    `;

    // Wrong branch_id
    await expect(
      ctx.adminPool.query(baseInsert, [
        fx.branchBId,
        fx.groupAId,
        lessonA,
        fx.studentA1Id,
        attA,
        fx.teacherA1Id,
        uniqKey('bad-branch'),
        sha256('bad-branch'),
      ]),
    ).rejects.toThrow(/PROVENANCE_MISMATCH|foreign key/i);

    // Wrong group_id
    await expect(
      ctx.adminPool.query(baseInsert, [
        fx.branchAId,
        fx.groupBId,
        lessonA,
        fx.studentA1Id,
        attA,
        fx.teacherA1Id,
        uniqKey('bad-group'),
        sha256('bad-group'),
      ]),
    ).rejects.toThrow(/LESSON_GROUP_MISMATCH|foreign key/i);

    // Wrong student_id (another student in same group)
    await expect(
      ctx.adminPool.query(baseInsert, [
        fx.branchAId,
        fx.groupAId,
        lessonA,
        fx.studentA2Id,
        attA,
        fx.teacherA1Id,
        uniqKey('bad-student'),
        sha256('bad-student'),
      ]),
    ).rejects.toThrow(/PROVENANCE_MISMATCH|foreign key/i);

    // Cross-branch teacher
    await expect(
      ctx.adminPool.query(baseInsert, [
        fx.branchAId,
        fx.groupAId,
        lessonA,
        fx.studentA1Id,
        attA,
        fx.teacherBId,
        uniqKey('cross-branch-teacher'),
        sha256('cross-branch-teacher'),
      ]),
    ).rejects.toThrow(/CROSS_BRANCH_COIN_LEDGER_TEACHER/);

    // Non-TEACHER roles (BRANCH_ADMIN, SYSTEM_ADMIN, TOP_MANAGER)
    for (const actorId of [fx.branchAdminAId, fx.systemAdminId, fx.topManagerId]) {
      await expect(
        ctx.adminPool.query(baseInsert, [
          fx.branchAId,
          fx.groupAId,
          lessonA,
          fx.studentA1Id,
          attA,
          actorId,
          uniqKey('non-teacher'),
          sha256('non-teacher'),
        ]),
      ).rejects.toThrow(/Only TEACHER may issue coin EARN entries/);
    }

    // Inactive teacher
    await expect(
      ctx.adminPool.query(baseInsert, [
        fx.branchAId,
        fx.groupAId,
        lessonA,
        fx.studentA1Id,
        attA,
        fx.inactiveTeacherAId,
        uniqKey('inactive-teacher'),
        sha256('inactive-teacher'),
      ]),
    ).rejects.toThrow(/COIN_LEDGER_TEACHER_INACTIVE_OR_MISSING/);
  });

  it('3. rejects EARN when no attendance record exists for (lesson, student)', async () => {
    const { lessonId } = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupAId,
      studentId: fx.studentA1Id,
      markerUserId: fx.teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });

    const missingAttendanceId = crypto.randomUUID();
    await expect(
      ctx.adminPool.query(
        `INSERT INTO coin_ledger_entries (
           entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
           teacher_id, amount_delta, idempotency_key, request_payload_hash
         ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 15, $7, $8)`,
        [
          fx.branchAId,
          fx.groupAId,
          lessonId,
          fx.studentA2Id,
          missingAttendanceId,
          fx.teacherA1Id,
          uniqKey('no-attendance'),
          sha256('no-attendance'),
        ],
      ),
    ).rejects.toThrow(/COIN_LEDGER_ATTENDANCE_REQUIRED/);
  });

  it('4. allows EARN for all four attendance statuses: PRESENT, ABSENT, LATE, EXCUSED', async () => {
    const statuses: Array<'PRESENT' | 'ABSENT' | 'LATE' | 'EXCUSED'> = [
      'PRESENT',
      'ABSENT',
      'LATE',
      'EXCUSED',
    ];
    const students = [fx.studentA1Id, fx.studentA2Id, fx.studentA3Id, fx.studentA4Id];

    for (let i = 0; i < statuses.length; i += 1) {
      const status = statuses[i]!;
      const studentId = students[i]!;
      const { lessonId, attendanceId } = await createLessonWithAttendance(ctx.adminPool, {
        branchId: fx.branchAId,
        groupId: fx.groupAId,
        studentId,
        markerUserId: fx.teacherA1Id,
        attendanceStatus: status,
        offsetMinutesAgo: nextOffsetMinutes(),
      });

      const res = await ctx.appConn.pool.query<{ amount_delta: number }>(
        `INSERT INTO coin_ledger_entries (
           entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
           teacher_id, amount_delta, idempotency_key, request_payload_hash
         ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING amount_delta`,
        [
          fx.branchAId,
          fx.groupAId,
          lessonId,
          studentId,
          attendanceId,
          fx.teacherA1Id,
          (i + 1) * 5,
          uniqKey(`status-${status}`),
          sha256(`status-${status}`),
        ],
      );
      expect(res.rows[0]?.amount_delta).toBe((i + 1) * 5);
    }
  });

  it('5. rejects EARN for CANCELLED and RESCHEDULED lessons', async () => {
    // RESCHEDULED lesson (with existing attendance)
    const { lessonId: reschLessonId, attendanceId: reschAttId } = await createLessonWithAttendance(
      ctx.adminPool,
      {
        branchId: fx.branchAId,
        groupId: fx.groupAId,
        studentId: fx.studentA1Id,
        markerUserId: fx.teacherA1Id,
        lessonStatus: 'RESCHEDULED',
        offsetMinutesAgo: nextOffsetMinutes(),
      },
    );

    await expect(
      ctx.adminPool.query(
        `INSERT INTO coin_ledger_entries (
           entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
           teacher_id, amount_delta, idempotency_key, request_payload_hash
         ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 10, $7, $8)`,
        [
          fx.branchAId,
          fx.groupAId,
          reschLessonId,
          fx.studentA1Id,
          reschAttId,
          fx.teacherA1Id,
          uniqKey('resch-lesson'),
          sha256('resch-lesson'),
        ],
      ),
    ).rejects.toThrow(/Coin EARN is not permitted for RESCHEDULED lesson/);

    // CANCELLED lesson (create cancelled lesson directly without attendance; trigger checks lesson status before attendance)
    const offsetMin = nextOffsetMinutes();
    const cancelledLessonRes = await ctx.adminPool.query<{ id: string }>(
      `WITH ts AS (SELECT now() - ($2 || ' minutes')::interval AS s_at)
       INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at, status)
       SELECT $1, (s_at AT TIME ZONE 'Asia/Tashkent')::date, s_at, s_at + interval '10 seconds', 'CANCELLED'
       FROM ts
       RETURNING id`,
      [fx.groupAId, offsetMin],
    );
    const cancelledLessonId = cancelledLessonRes.rows[0]!.id;

    await expect(
      ctx.adminPool.query(
        `INSERT INTO coin_ledger_entries (
           entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
           teacher_id, amount_delta, idempotency_key, request_payload_hash
         ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 10, $7, $8)`,
        [
          fx.branchAId,
          fx.groupAId,
          cancelledLessonId,
          fx.studentA1Id,
          crypto.randomUUID(),
          fx.teacherA1Id,
          uniqKey('cancelled-lesson'),
          sha256('cancelled-lesson'),
        ],
      ),
    ).rejects.toThrow(/Coin EARN is not permitted for CANCELLED lesson/);
  });

  it('6. allows zero and large positive amounts, rejects negative EARN and non-existent SPEND/REFUND types', async () => {
    const l1 = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupAId,
      studentId: fx.studentA1Id,
      markerUserId: fx.teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });
    const l2 = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupAId,
      studentId: fx.studentA2Id,
      markerUserId: fx.teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });

    // Zero amount
    const zeroRes = await ctx.appConn.pool.query<{ amount_delta: number }>(
      `INSERT INTO coin_ledger_entries (
         entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
         teacher_id, amount_delta, idempotency_key, request_payload_hash
       ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 0, $7, $8)
       RETURNING amount_delta`,
      [
        fx.branchAId,
        fx.groupAId,
        l1.lessonId,
        fx.studentA1Id,
        l1.attendanceId,
        fx.teacherA1Id,
        uniqKey('zero-amount'),
        sha256('zero-amount'),
      ],
    );
    expect(zeroRes.rows[0]?.amount_delta).toBe(0);

    // Large positive amount (no artificial upper cap)
    const largeRes = await ctx.appConn.pool.query<{ amount_delta: number }>(
      `INSERT INTO coin_ledger_entries (
         entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
         teacher_id, amount_delta, idempotency_key, request_payload_hash
       ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 1000000, $7, $8)
       RETURNING amount_delta`,
      [
        fx.branchAId,
        fx.groupAId,
        l2.lessonId,
        fx.studentA2Id,
        l2.attendanceId,
        fx.teacherA1Id,
        uniqKey('large-amount'),
        sha256('large-amount'),
      ],
    );
    expect(largeRes.rows[0]?.amount_delta).toBe(1000000);

    // Negative EARN rejected
    const l3 = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupAId,
      studentId: fx.studentA3Id,
      markerUserId: fx.teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });
    await expect(
      ctx.adminPool.query(
        `INSERT INTO coin_ledger_entries (
           entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
           teacher_id, amount_delta, idempotency_key, request_payload_hash
         ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, -5, $7, $8)`,
        [
          fx.branchAId,
          fx.groupAId,
          l3.lessonId,
          fx.studentA3Id,
          l3.attendanceId,
          fx.teacherA1Id,
          uniqKey('neg-earn'),
          sha256('neg-earn'),
        ],
      ),
    ).rejects.toThrow(/coin_ledger_entry_amount_parent_check/);

    // SPEND and REFUND do not exist in enum
    for (const badType of ['SPEND', 'REFUND']) {
      await expect(
        ctx.adminPool.query(
          `INSERT INTO coin_ledger_entries (
             entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
             teacher_id, amount_delta, idempotency_key, request_payload_hash
           ) VALUES ($1::coin_ledger_entry_type, $2, $3, $4, $5, $6, $7, 5, $8, $9)`,
          [
            badType,
            fx.branchAId,
            fx.groupAId,
            l3.lessonId,
            fx.studentA3Id,
            l3.attendanceId,
            fx.teacherA1Id,
            uniqKey(`bad-type-${badType}`),
            sha256(`bad-type-${badType}`),
          ],
        ),
      ).rejects.toThrow(/invalid input value for enum coin_ledger_entry_type/);
    }
  });

  it('7. blocks ordinary UPDATE, DELETE, and TRUNCATE statements via append-only triggers (hard boundary is educore_app; superusers can bypass triggers)', async () => {
    const { lessonId, attendanceId } = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupAId,
      studentId: fx.studentA1Id,
      markerUserId: fx.teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });

    const inserted = await ctx.adminPool.query<{ id: string }>(
      `INSERT INTO coin_ledger_entries (
         entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
         teacher_id, amount_delta, idempotency_key, request_payload_hash
       ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 20, $7, $8)
       RETURNING id`,
      [
        fx.branchAId,
        fx.groupAId,
        lessonId,
        fx.studentA1Id,
        attendanceId,
        fx.teacherA1Id,
        uniqKey('append-only'),
        sha256('append-only'),
      ],
    );
    const entryId = inserted.rows[0]!.id;

    await expect(
      ctx.adminPool.query(`UPDATE coin_ledger_entries SET amount_delta = 99 WHERE id = $1`, [
        entryId,
      ]),
    ).rejects.toThrow(/coin_ledger_entries is append-only: UPDATE is prohibited/);

    await expect(
      ctx.adminPool.query(`DELETE FROM coin_ledger_entries WHERE id = $1`, [entryId]),
    ).rejects.toThrow(/coin_ledger_entries is append-only: DELETE is prohibited/);

    await expect(
      ctx.adminPool.query(`TRUNCATE TABLE coin_ledger_entries`),
    ).rejects.toThrow(/coin_ledger_entries is append-only: TRUNCATE is prohibited/);
  });

  it('8 & 9. supports append-only EARN_CORRECTION (increase, decrease, reduce to zero) and blocks invalid corrections', async () => {
    const { lessonId, attendanceId } = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupAId,
      studentId: fx.studentA1Id,
      markerUserId: fx.teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });

    // Initial EARN = 10
    const earnRes = await ctx.appConn.pool.query<{ id: string }>(
      `INSERT INTO coin_ledger_entries (
         entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
         teacher_id, amount_delta, idempotency_key, request_payload_hash
       ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 10, $7, $8)
       RETURNING id`,
      [
        fx.branchAId,
        fx.groupAId,
        lessonId,
        fx.studentA1Id,
        attendanceId,
        fx.teacherA1Id,
        uniqKey('corr-earn'),
        sha256('corr-earn'),
      ],
    );
    const parentId = earnRes.rows[0]!.id;

    // Positive correction (+5 -> effective 15)
    const corr1Res = await ctx.appConn.pool.query<{ id: string }>(
      `INSERT INTO coin_ledger_entries (
         entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
         teacher_id, amount_delta, parent_entry_id, idempotency_key, request_payload_hash, reason
       ) VALUES ('EARN_CORRECTION', $1, $2, $3, $4, $5, $6, 5, $7, $8, $9, 'Qo‘shimcha ball')
       RETURNING id`,
      [
        fx.branchAId,
        fx.groupAId,
        lessonId,
        fx.studentA1Id,
        attendanceId,
        fx.teacherA1Id,
        parentId,
        uniqKey('corr-plus5'),
        sha256('corr-plus5'),
      ],
    );
    const corr1Id = corr1Res.rows[0]!.id;

    // Negative correction (-8 -> effective 7)
    await ctx.appConn.pool.query(
      `INSERT INTO coin_ledger_entries (
         entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
         teacher_id, amount_delta, parent_entry_id, idempotency_key, request_payload_hash
       ) VALUES ('EARN_CORRECTION', $1, $2, $3, $4, $5, $6, -8, $7, $8, $9)`,
      [
        fx.branchAId,
        fx.groupAId,
        lessonId,
        fx.studentA1Id,
        attendanceId,
        fx.teacherA1Id,
        parentId,
        uniqKey('corr-minus8'),
        sha256('corr-minus8'),
      ],
    );

    // Negative correction to exact zero (-7 -> effective 0)
    await ctx.appConn.pool.query(
      `INSERT INTO coin_ledger_entries (
         entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
         teacher_id, amount_delta, parent_entry_id, idempotency_key, request_payload_hash
       ) VALUES ('EARN_CORRECTION', $1, $2, $3, $4, $5, $6, -7, $7, $8, $9)`,
      [
        fx.branchAId,
        fx.groupAId,
        lessonId,
        fx.studentA1Id,
        attendanceId,
        fx.teacherA1Id,
        parentId,
        uniqKey('corr-to-zero'),
        sha256('corr-to-zero'),
      ],
    );

    const sumZero = await ctx.appConn.pool.query<{ total: string; rows: string }>(
      `SELECT SUM(amount_delta)::text AS total, COUNT(*)::text AS rows
         FROM coin_ledger_entries
        WHERE lesson_id = $1 AND student_id = $2`,
      [lessonId, fx.studentA1Id],
    );
    expect(sumZero.rows[0]).toEqual({ total: '0', rows: '4' });

    // Further negative correction below 0 MUST be rejected
    await expect(
      ctx.appConn.pool.query(
        `INSERT INTO coin_ledger_entries (
           entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
           teacher_id, amount_delta, parent_entry_id, idempotency_key, request_payload_hash
         ) VALUES ('EARN_CORRECTION', $1, $2, $3, $4, $5, $6, -1, $7, $8, $9)`,
        [
          fx.branchAId,
          fx.groupAId,
          lessonId,
          fx.studentA1Id,
          attendanceId,
          fx.teacherA1Id,
          parentId,
          uniqKey('corr-below-zero'),
          sha256('corr-below-zero'),
        ],
      ),
    ).rejects.toThrow(/Effective EARN amount cannot become negative/);

    // Correction referencing another EARN_CORRECTION (instead of original EARN) MUST be rejected
    await expect(
      ctx.appConn.pool.query(
        `INSERT INTO coin_ledger_entries (
           entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
           teacher_id, amount_delta, parent_entry_id, idempotency_key, request_payload_hash
         ) VALUES ('EARN_CORRECTION', $1, $2, $3, $4, $5, $6, 3, $7, $8, $9)`,
        [
          fx.branchAId,
          fx.groupAId,
          lessonId,
          fx.studentA1Id,
          attendanceId,
          fx.teacherA1Id,
          corr1Id,
          uniqKey('corr-of-corr'),
          sha256('corr-of-corr'),
        ],
      ),
    ).rejects.toThrow(/Correction must reference an original EARN entry/);

    // Correction with zero delta MUST be rejected
    await expect(
      ctx.appConn.pool.query(
        `INSERT INTO coin_ledger_entries (
           entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
           teacher_id, amount_delta, parent_entry_id, idempotency_key, request_payload_hash
         ) VALUES ('EARN_CORRECTION', $1, $2, $3, $4, $5, $6, 0, $7, $8, $9)`,
        [
          fx.branchAId,
          fx.groupAId,
          lessonId,
          fx.studentA1Id,
          attendanceId,
          fx.teacherA1Id,
          parentId,
          uniqKey('corr-zero-delta'),
          sha256('corr-zero-delta'),
        ],
      ),
    ).rejects.toThrow(/coin_ledger_entry_amount_parent_check/);

    // Correction with mismatched lesson/student provenance MUST be rejected
    const other = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupAId,
      studentId: fx.studentA2Id,
      markerUserId: fx.teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });
    await expect(
      ctx.appConn.pool.query(
        `INSERT INTO coin_ledger_entries (
           entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
           teacher_id, amount_delta, parent_entry_id, idempotency_key, request_payload_hash
         ) VALUES ('EARN_CORRECTION', $1, $2, $3, $4, $5, $6, 5, $7, $8, $9)`,
        [
          fx.branchAId,
          fx.groupAId,
          other.lessonId,
          fx.studentA2Id,
          other.attendanceId,
          fx.teacherA1Id,
          parentId,
          uniqKey('corr-wrong-parent'),
          sha256('corr-wrong-parent'),
        ],
      ),
    ).rejects.toThrow(/COIN_LEDGER_CORRECTION_PROVENANCE_MISMATCH|foreign key/i);
  });

  it('10. enforces exclusive 24-hour deadline boundary with PostgreSQL microsecond precision', async () => {
    const client = await ctx.adminPool.connect();
    try {
      // Case A: Just BEFORE wall-clock deadline (clock_timestamp() < scheduled_end_at + 24 hours) -> ALLOWED
      await client.query('BEGIN');
      const beforeRes = await client.query<{ lesson_id: string }>(
        `WITH t AS (SELECT clock_timestamp() - interval '24 hours' + interval '500 milliseconds' AS end_at)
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
         RETURNING id AS lesson_id`,
        [fx.groupAId],
      );
      const beforeLessonId = beforeRes.rows[0]!.lesson_id;

      const beforeAttRes = await client.query<{ id: string }>(
        `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
         VALUES ($1, $2, $3, $4, 'PRESENT', $5)
         RETURNING id`,
        [beforeLessonId, fx.groupAId, fx.branchAId, fx.studentA1Id, fx.teacherA1Id],
      );
      const beforeAttId = beforeAttRes.rows[0]!.id;

      const beforeEarn = await client.query<{ id: string }>(
        `INSERT INTO coin_ledger_entries (
           entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
           teacher_id, amount_delta, idempotency_key, request_payload_hash
         ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 12, $7, $8)
         RETURNING id`,
        [
          fx.branchAId,
          fx.groupAId,
          beforeLessonId,
          fx.studentA1Id,
          beforeAttId,
          fx.teacherA1Id,
          uniqKey('deadline-1us-before'),
          sha256('deadline-1us-before'),
        ],
      );
      expect(beforeEarn.rows[0]?.id).toBeTruthy();

      // Correction 1 microsecond before deadline is also ALLOWED
      const beforeCorr = await client.query<{ id: string }>(
        `INSERT INTO coin_ledger_entries (
           entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
           teacher_id, amount_delta, parent_entry_id, idempotency_key, request_payload_hash
         ) VALUES ('EARN_CORRECTION', $1, $2, $3, $4, $5, $6, -2, $7, $8, $9)
         RETURNING id`,
        [
          fx.branchAId,
          fx.groupAId,
          beforeLessonId,
          fx.studentA1Id,
          beforeAttId,
          fx.teacherA1Id,
          beforeEarn.rows[0]!.id,
          uniqKey('deadline-corr-1us-before'),
          sha256('deadline-corr-1us-before'),
        ],
      );
      expect(beforeCorr.rows[0]?.id).toBeTruthy();
      await client.query('ROLLBACK');

      // Case B: AT deadline (clock_timestamp() >= scheduled_end_at + 24 hours) -> REJECTED (exclusive boundary)
      await client.query('BEGIN');
      // Insert lesson & attendance bypassing attendance deadline trigger ONLY to set up exact-deadline state
      const exactLessonRes = await client.query<{ id: string }>(
        `WITH t AS (SELECT clock_timestamp() - interval '24 hours' AS end_at)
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
      const exactLessonId = exactLessonRes.rows[0]!.id;

      await client.query(`ALTER TABLE attendance DISABLE TRIGGER attendance_enforce_rules`);
      const exactAttRes = await client.query<{ id: string }>(
        `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
         VALUES ($1, $2, $3, $4, 'PRESENT', $5)
         RETURNING id`,
        [exactLessonId, fx.groupAId, fx.branchAId, fx.studentA1Id, fx.teacherA1Id],
      );
      await client.query(`ALTER TABLE attendance ENABLE TRIGGER attendance_enforce_rules`);
      const exactAttId = exactAttRes.rows[0]!.id;

      await expect(
        client.query(
          `INSERT INTO coin_ledger_entries (
             entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
             teacher_id, amount_delta, idempotency_key, request_payload_hash
           ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 10, $7, $8)`,
          [
            fx.branchAId,
            fx.groupAId,
            exactLessonId,
            fx.studentA1Id,
            exactAttId,
            fx.teacherA1Id,
            uniqKey('deadline-exact'),
            sha256('deadline-exact'),
          ],
        ),
      ).rejects.toThrow(/Coin ledger is locked at scheduled_end_at \+ 24 hours/);
      await client.query('ROLLBACK');

      // Case C: 1 microsecond AFTER deadline (clock_timestamp() > scheduled_end_at + 24 hours) -> REJECTED for EARN_CORRECTION
      await client.query('BEGIN');
      const afterLessonRes = await client.query<{ id: string }>(
        `WITH t AS (SELECT clock_timestamp() - interval '24 hours' - interval '1 microsecond' AS end_at)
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
      const afterLessonId = afterLessonRes.rows[0]!.id;

      await client.query(`ALTER TABLE attendance DISABLE TRIGGER attendance_enforce_rules`);
      const afterAttRes = await client.query<{ id: string }>(
        `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
         VALUES ($1, $2, $3, $4, 'PRESENT', $5)
         RETURNING id`,
        [afterLessonId, fx.groupAId, fx.branchAId, fx.studentA1Id, fx.teacherA1Id],
      );
      await client.query(`ALTER TABLE attendance ENABLE TRIGGER attendance_enforce_rules`);
      const afterAttId = afterAttRes.rows[0]!.id;

      // Seed an existing EARN row by temporarily disabling trigger to test post-deadline EARN_CORRECTION rejection
      await client.query(`ALTER TABLE coin_ledger_entries DISABLE TRIGGER coin_ledger_enforce_rules`);
      const seededEarn = await client.query<{ id: string }>(
        `INSERT INTO coin_ledger_entries (
           entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
           teacher_id, amount_delta, idempotency_key, request_payload_hash
         ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 10, $7, $8)
         RETURNING id`,
        [
          fx.branchAId,
          fx.groupAId,
          afterLessonId,
          fx.studentA1Id,
          afterAttId,
          fx.teacherA1Id,
          uniqKey('deadline-seeded-earn'),
          sha256('deadline-seeded-earn'),
        ],
      );
      await client.query(`ALTER TABLE coin_ledger_entries ENABLE TRIGGER coin_ledger_enforce_rules`);

      await expect(
        client.query(
          `INSERT INTO coin_ledger_entries (
             entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
             teacher_id, amount_delta, parent_entry_id, idempotency_key, request_payload_hash
           ) VALUES ('EARN_CORRECTION', $1, $2, $3, $4, $5, $6, -5, $7, $8, $9)`,
          [
            fx.branchAId,
            fx.groupAId,
            afterLessonId,
            fx.studentA1Id,
            afterAttId,
            fx.teacherA1Id,
            seededEarn.rows[0]!.id,
            uniqKey('deadline-corr-1us-after'),
            sha256('deadline-corr-1us-after'),
          ],
        ),
      ).rejects.toThrow(/Coin ledger is locked at scheduled_end_at \+ 24 hours/);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('10b. H1 regression: rejects EARN and EARN_CORRECTION when transaction starts before deadline but inserts after wall-clock deadline', async () => {
    // Create a lesson whose 24-hour deadline is 150ms in the future from now, with attendance and an initial EARN
    const setupRes = await ctx.adminPool.query<{ lesson_id: string; scheduled_end_at: string }>(
      `WITH t AS (SELECT clock_timestamp() - interval '24 hours' + interval '150 milliseconds' AS end_at)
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
       RETURNING id AS lesson_id, scheduled_end_at`,
      [fx.groupAId],
    );
    const lessonId = setupRes.rows[0]!.lesson_id;

    // Two students with attendance on this lesson: studentA1 for EARN test, studentA2 for EARN_CORRECTION test
    const att1Res = await ctx.adminPool.query<{ id: string }>(
      `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
       VALUES ($1, $2, $3, $4, 'PRESENT', $5)
       RETURNING id`,
      [lessonId, fx.groupAId, fx.branchAId, fx.studentA1Id, fx.teacherA1Id],
    );
    const att2Res = await ctx.adminPool.query<{ id: string }>(
      `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
       VALUES ($1, $2, $3, $4, 'PRESENT', $5)
       RETURNING id`,
      [lessonId, fx.groupAId, fx.branchAId, fx.studentA2Id, fx.teacherA1Id],
    );
    const att1Id = att1Res.rows[0]!.id;
    const att2Id = att2Res.rows[0]!.id;

    const initialEarnRes = await ctx.appConn.pool.query<{ id: string }>(
      `INSERT INTO coin_ledger_entries (
         entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
         teacher_id, amount_delta, idempotency_key, request_payload_hash
       ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 10, $7, $8)
       RETURNING id`,
      [
        fx.branchAId,
        fx.groupAId,
        lessonId,
        fx.studentA2Id,
        att2Id,
        fx.teacherA1Id,
        uniqKey('h1-initial-earn'),
        sha256('h1-initial-earn'),
      ],
    );
    const parentEarnId = initialEarnRes.rows[0]!.id;

    const client = await ctx.appConn.pool.connect();
    try {
      // Begin transaction BEFORE the deadline
      await client.query('BEGIN');

      // Wait ~220ms inside the open transaction so wall-clock time crosses scheduled_end_at + 24 hours
      await client.query('SELECT pg_sleep(0.22)');

      // Prove the old now()-based trigger WOULD have allowed the insert, while wall-clock has passed the deadline
      const timingRes = await client.query<{
        tx_start_before_deadline: boolean;
        wall_clock_at_or_after_deadline: boolean;
      }>(
        `SELECT
           (now() < scheduled_end_at + interval '24 hours') AS tx_start_before_deadline,
           (clock_timestamp() >= scheduled_end_at + interval '24 hours') AS wall_clock_at_or_after_deadline
         FROM lessons
         WHERE id = $1`,
        [lessonId],
      );
      expect(timingRes.rows[0]).toEqual({
        tx_start_before_deadline: true,
        wall_clock_at_or_after_deadline: true,
      });

      // Valid EARN INSERT must be rejected despite transaction starting before deadline
      await client.query('SAVEPOINT sp_earn');
      await expect(
        client.query(
          `INSERT INTO coin_ledger_entries (
             entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
             teacher_id, amount_delta, idempotency_key, request_payload_hash
           ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 15, $7, $8)`,
          [
            fx.branchAId,
            fx.groupAId,
            lessonId,
            fx.studentA1Id,
            att1Id,
            fx.teacherA1Id,
            uniqKey('h1-late-earn'),
            sha256('h1-late-earn'),
          ],
        ),
      ).rejects.toThrow(/Coin ledger is locked at scheduled_end_at \+ 24 hours/);
      await client.query('ROLLBACK TO SAVEPOINT sp_earn');

      // Valid EARN_CORRECTION INSERT must also be rejected despite transaction starting before deadline
      await client.query('SAVEPOINT sp_corr');
      await expect(
        client.query(
          `INSERT INTO coin_ledger_entries (
             entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
             teacher_id, amount_delta, parent_entry_id, idempotency_key, request_payload_hash
           ) VALUES ('EARN_CORRECTION', $1, $2, $3, $4, $5, $6, -5, $7, $8, $9)`,
          [
            fx.branchAId,
            fx.groupAId,
            lessonId,
            fx.studentA2Id,
            att2Id,
            fx.teacherA1Id,
            parentEarnId,
            uniqKey('h1-late-corr'),
            sha256('h1-late-corr'),
          ],
        ),
      ).rejects.toThrow(/Coin ledger is locked at scheduled_end_at \+ 24 hours/);
      await client.query('ROLLBACK TO SAVEPOINT sp_corr');

      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('11. grants educore_app SELECT and INSERT only (denies UPDATE, DELETE, TRUNCATE)', async () => {
    const privs = await ctx.adminPool.query<{
      can_select: boolean;
      can_insert: boolean;
      can_update: boolean;
      can_delete: boolean;
      can_truncate: boolean;
    }>(
      `SELECT
         has_table_privilege('educore_app', 'public.coin_ledger_entries', 'SELECT') AS can_select,
         has_table_privilege('educore_app', 'public.coin_ledger_entries', 'INSERT') AS can_insert,
         has_table_privilege('educore_app', 'public.coin_ledger_entries', 'UPDATE') AS can_update,
         has_table_privilege('educore_app', 'public.coin_ledger_entries', 'DELETE') AS can_delete,
         has_table_privilege('educore_app', 'public.coin_ledger_entries', 'TRUNCATE') AS can_truncate`,
    );

    expect(privs.rows[0]).toEqual({
      can_select: true,
      can_insert: true,
      can_update: false,
      can_delete: false,
      can_truncate: false,
    });

    // Runtime verification via educore_app connection
    await expect(ctx.appConn.pool.query(`SELECT count(*) FROM coin_ledger_entries`)).resolves.toBeTruthy();

    await expect(
      ctx.appConn.pool.query(`UPDATE coin_ledger_entries SET amount_delta = 1`),
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      ctx.appConn.pool.query(`DELETE FROM coin_ledger_entries`),
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      ctx.appConn.pool.query(`TRUNCATE TABLE coin_ledger_entries`),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('12. handles concurrency, duplicate EARN, teacher-scoped idempotency, and concurrent negative corrections safely', async () => {
    // 12a. Concurrent duplicate EARN for same (lesson_id, student_id) with distinct idempotency keys
    const dup = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupAId,
      studentId: fx.studentA1Id,
      markerUserId: fx.teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });

    const dupResults = await Promise.allSettled([
      ctx.appConn.pool.query(
        `INSERT INTO coin_ledger_entries (
           entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
           teacher_id, amount_delta, idempotency_key, request_payload_hash
         ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 10, $7, $8)`,
        [
          fx.branchAId,
          fx.groupAId,
          dup.lessonId,
          fx.studentA1Id,
          dup.attendanceId,
          fx.teacherA1Id,
          uniqKey('race-earn-1'),
          sha256('race-earn-1'),
        ],
      ),
      ctx.appConn.pool.query(
        `INSERT INTO coin_ledger_entries (
           entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
           teacher_id, amount_delta, idempotency_key, request_payload_hash
         ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 15, $7, $8)`,
        [
          fx.branchAId,
          fx.groupAId,
          dup.lessonId,
          fx.studentA1Id,
          dup.attendanceId,
          fx.teacherA1Id,
          uniqKey('race-earn-2'),
          sha256('race-earn-2'),
        ],
      ),
    ]);

    const dupFulfilled = dupResults.filter((r) => r.status === 'fulfilled');
    const dupRejected = dupResults.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(dupFulfilled).toHaveLength(1);
    expect(dupRejected).toHaveLength(1);
    expect((dupRejected[0]!.reason as { code?: string }).code).toBe('23505');

    // 12b. Teacher-scoped idempotency key: same teacher reusing key fails with 23505; different teacher can use same key
    const idemLesson1 = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupAId,
      studentId: fx.studentA2Id,
      markerUserId: fx.teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });
    const idemLesson2 = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupAId,
      studentId: fx.studentA3Id,
      markerUserId: fx.teacherA2Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });
    const sharedKey = uniqKey('shared-idem');

    await ctx.appConn.pool.query(
      `INSERT INTO coin_ledger_entries (
         entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
         teacher_id, amount_delta, idempotency_key, request_payload_hash
       ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 10, $7, $8)`,
      [
        fx.branchAId,
        fx.groupAId,
        idemLesson1.lessonId,
        fx.studentA2Id,
        idemLesson1.attendanceId,
        fx.teacherA1Id,
        sharedKey,
        sha256('payload-A'),
      ],
    );

    // Same teacher, same key, different payload -> 23505 (enables API layer to compare request_payload_hash and return 409)
    await expect(
      ctx.appConn.pool.query(
        `INSERT INTO coin_ledger_entries (
           entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
           teacher_id, amount_delta, idempotency_key, request_payload_hash
         ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 20, $7, $8)`,
        [
          fx.branchAId,
          fx.groupAId,
          idemLesson2.lessonId,
          fx.studentA3Id,
          idemLesson2.attendanceId,
          fx.teacherA1Id,
          sharedKey,
          sha256('payload-B'),
        ],
      ),
    ).rejects.toMatchObject({ code: '23505' });

    // Different teacher (assigned to groupB), same key -> ALLOWED (unique per teacher_id)
    const idemLessonB = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchBId,
      groupId: fx.groupBId,
      studentId: fx.studentBId,
      markerUserId: fx.teacherBId,
      offsetMinutesAgo: nextOffsetMinutes(),
    });
    const otherTeacherRes = await ctx.appConn.pool.query<{ id: string }>(
      `INSERT INTO coin_ledger_entries (
         entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
         teacher_id, amount_delta, idempotency_key, request_payload_hash
       ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 20, $7, $8)
       RETURNING id`,
      [
        fx.branchBId,
        fx.groupBId,
        idemLessonB.lessonId,
        fx.studentBId,
        idemLessonB.attendanceId,
        fx.teacherBId,
        sharedKey,
        sha256('payload-B'),
      ],
    );
    expect(otherTeacherRes.rows[0]?.id).toBeTruthy();

    // 12c. Concurrent negative corrections on balance 10: two simultaneous -6 deltas -> exactly 1 succeeds, balance stays 4 (>= 0)
    const corrRace = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupAId,
      studentId: fx.studentA4Id,
      markerUserId: fx.teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });
    const baseEarn = await ctx.appConn.pool.query<{ id: string }>(
      `INSERT INTO coin_ledger_entries (
         entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
         teacher_id, amount_delta, idempotency_key, request_payload_hash
       ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 10, $7, $8)
       RETURNING id`,
      [
        fx.branchAId,
        fx.groupAId,
        corrRace.lessonId,
        fx.studentA4Id,
        corrRace.attendanceId,
        fx.teacherA1Id,
        uniqKey('race-corr-base'),
        sha256('race-corr-base'),
      ],
    );
    const baseEarnId = baseEarn.rows[0]!.id;

    const corrRaceResults = await Promise.allSettled([
      ctx.appConn.pool.query(
        `INSERT INTO coin_ledger_entries (
           entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
           teacher_id, amount_delta, parent_entry_id, idempotency_key, request_payload_hash
         ) VALUES ('EARN_CORRECTION', $1, $2, $3, $4, $5, $6, -6, $7, $8, $9)`,
        [
          fx.branchAId,
          fx.groupAId,
          corrRace.lessonId,
          fx.studentA4Id,
          corrRace.attendanceId,
          fx.teacherA1Id,
          baseEarnId,
          uniqKey('race-corr-1'),
          sha256('race-corr-1'),
        ],
      ),
      ctx.appConn.pool.query(
        `INSERT INTO coin_ledger_entries (
           entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
           teacher_id, amount_delta, parent_entry_id, idempotency_key, request_payload_hash
         ) VALUES ('EARN_CORRECTION', $1, $2, $3, $4, $5, $6, -6, $7, $8, $9)`,
        [
          fx.branchAId,
          fx.groupAId,
          corrRace.lessonId,
          fx.studentA4Id,
          corrRace.attendanceId,
          fx.teacherA1Id,
          baseEarnId,
          uniqKey('race-corr-2'),
          sha256('race-corr-2'),
        ],
      ),
    ]);

    const corrFulfilled = corrRaceResults.filter((r) => r.status === 'fulfilled');
    const corrRejected = corrRaceResults.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(corrFulfilled).toHaveLength(1);
    expect(corrRejected).toHaveLength(1);
    expect((corrRejected[0]!.reason as { code?: string }).code).toBe('23514');

    const finalSum = await ctx.appConn.pool.query<{ total: string }>(
      `SELECT SUM(amount_delta)::text AS total
         FROM coin_ledger_entries
        WHERE lesson_id = $1 AND student_id = $2`,
      [corrRace.lessonId, fx.studentA4Id],
    );
    expect(finalSum.rows[0]?.total).toBe('4');
  });

  it('13. H2 regression: enforces active teacher-group assignment for EARN and EARN_CORRECTION', async () => {
    // 13a. Active assigned teacher (teacherA1 -> groupA) succeeds for EARN
    const lActive = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupAId,
      studentId: fx.studentA1Id,
      markerUserId: fx.teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });
    const earnRes = await ctx.appConn.pool.query<{ id: string }>(
      `INSERT INTO coin_ledger_entries (
         entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
         teacher_id, amount_delta, idempotency_key, request_payload_hash
       ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 15, $7, $8)
       RETURNING id`,
      [
        fx.branchAId,
        fx.groupAId,
        lActive.lessonId,
        fx.studentA1Id,
        lActive.attendanceId,
        fx.teacherA1Id,
        uniqKey('h2-active-earn'),
        sha256('h2-active-earn'),
      ],
    );
    const earnId = earnRes.rows[0]!.id;
    expect(earnId).toBeTruthy();

    // 13b. Same-branch teacher without any assignment (teacherA3) is rejected for EARN
    const lUnassigned = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupAId,
      studentId: fx.studentA2Id,
      markerUserId: fx.teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });
    await expect(
      ctx.appConn.pool.query(
        `INSERT INTO coin_ledger_entries (
           entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
           teacher_id, amount_delta, idempotency_key, request_payload_hash
         ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 10, $7, $8)`,
        [
          fx.branchAId,
          fx.groupAId,
          lUnassigned.lessonId,
          fx.studentA2Id,
          lUnassigned.attendanceId,
          fx.teacherA3Id,
          uniqKey('h2-unassigned-earn'),
          sha256('h2-unassigned-earn'),
        ],
      ),
    ).rejects.toMatchObject({
      code: '23514',
      message: expect.stringMatching(/COIN_LEDGER_TEACHER_NOT_ASSIGNED_TO_GROUP/),
    });

    // 13c. Same-branch teacher assigned to another group (teacherA2 -> groupA2) is rejected for groupA
    await expect(
      ctx.appConn.pool.query(
        `INSERT INTO coin_ledger_entries (
           entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
           teacher_id, amount_delta, idempotency_key, request_payload_hash
         ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 10, $7, $8)`,
        [
          fx.branchAId,
          fx.groupAId,
          lUnassigned.lessonId,
          fx.studentA2Id,
          lUnassigned.attendanceId,
          fx.teacherA2Id,
          uniqKey('h2-other-group-earn'),
          sha256('h2-other-group-earn'),
        ],
      ),
    ).rejects.toMatchObject({
      code: '23514',
      message: expect.stringMatching(/COIN_LEDGER_TEACHER_NOT_ASSIGNED_TO_GROUP/),
    });

    // 13d. Unassigned teacher's EARN_CORRECTION on an existing EARN is rejected
    await expect(
      ctx.appConn.pool.query(
        `INSERT INTO coin_ledger_entries (
           entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
           teacher_id, amount_delta, parent_entry_id, idempotency_key, request_payload_hash
         ) VALUES ('EARN_CORRECTION', $1, $2, $3, $4, $5, $6, -5, $7, $8, $9)`,
        [
          fx.branchAId,
          fx.groupAId,
          lActive.lessonId,
          fx.studentA1Id,
          lActive.attendanceId,
          fx.teacherA3Id,
          earnId,
          uniqKey('h2-unassigned-corr'),
          sha256('h2-unassigned-corr'),
        ],
      ),
    ).rejects.toMatchObject({
      code: '23514',
      message: expect.stringMatching(/COIN_LEDGER_TEACHER_NOT_ASSIGNED_TO_GROUP/),
    });

    // 13e & 13f. Expired assignment and future assignment on a dedicated group are both rejected
    const tempGroupRes = await ctx.adminPool.query<{ id: string }>(
      `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
       VALUES ($1, $2, 'Math-Temp-H2', 'ODD', '14:00', '15:30') RETURNING id`,
      [fx.branchAId, fx.subjectA2Id],
    );
    const tempGroupId = tempGroupRes.rows[0]!.id;

    await adminEnrollStudent(ctx.adminPool, fx.branchAId, fx.studentA3Id, tempGroupId, fx.subjectA2Id);

    const lTemp = await createLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: tempGroupId,
      studentId: fx.studentA3Id,
      markerUserId: fx.branchAdminAId,
      offsetMinutesAgo: nextOffsetMinutes(),
    });

    // Insert expired assignment for teacherA3 (ended 1 minute ago) and future assignment for teacherA2 (starts in 1 hour)
    await ctx.adminPool.query(`ALTER TABLE group_teacher_assignments DISABLE TRIGGER gta_enforce_rules`);
    try {
      await ctx.adminPool.query(
        `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from, effective_to)
         VALUES ($1, $2, now() - interval '2 days', now() - interval '1 minute')`,
        [tempGroupId, fx.teacherA3Id],
      );
      await ctx.adminPool.query(
        `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from, effective_to)
         VALUES ($1, $2, now() + interval '1 hour', NULL)`,
        [tempGroupId, fx.teacherA2Id],
      );
    } finally {
      await ctx.adminPool.query(`ALTER TABLE group_teacher_assignments ENABLE TRIGGER gta_enforce_rules`);
    }

    // Expired assignment -> REJECTED
    await expect(
      ctx.appConn.pool.query(
        `INSERT INTO coin_ledger_entries (
           entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
           teacher_id, amount_delta, idempotency_key, request_payload_hash
         ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 10, $7, $8)`,
        [
          fx.branchAId,
          tempGroupId,
          lTemp.lessonId,
          fx.studentA3Id,
          lTemp.attendanceId,
          fx.teacherA3Id,
          uniqKey('h2-expired-assign'),
          sha256('h2-expired-assign'),
        ],
      ),
    ).rejects.toMatchObject({
      code: '23514',
      message: expect.stringMatching(/COIN_LEDGER_TEACHER_NOT_ASSIGNED_TO_GROUP/),
    });

    // Future assignment -> REJECTED
    await expect(
      ctx.appConn.pool.query(
        `INSERT INTO coin_ledger_entries (
           entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
           teacher_id, amount_delta, idempotency_key, request_payload_hash
         ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 10, $7, $8)`,
        [
          fx.branchAId,
          tempGroupId,
          lTemp.lessonId,
          fx.studentA3Id,
          lTemp.attendanceId,
          fx.teacherA2Id,
          uniqKey('h2-future-assign'),
          sha256('h2-future-assign'),
        ],
      ),
    ).rejects.toMatchObject({
      code: '23514',
      message: expect.stringMatching(/COIN_LEDGER_TEACHER_NOT_ASSIGNED_TO_GROUP/),
    });
  });
});

async function adminEnrollStudent(
  pool: pg.Pool,
  branchId: string,
  studentId: string,
  groupId: string,
  subjectId: string,
): Promise<void> {
  await pool.query(`ALTER TABLE group_memberships DISABLE TRIGGER gm_enforce_rules`);
  try {
    await pool.query(
      `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
       VALUES ($1, $2, $3, $4, now() - interval '3 days')`,
      [branchId, studentId, groupId, subjectId],
    );
  } finally {
    await pool.query(`ALTER TABLE group_memberships ENABLE TRIGGER gm_enforce_rules`);
  }
}
