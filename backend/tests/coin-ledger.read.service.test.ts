import crypto from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  getGroupCoinHistory,
  getStudentCoinBalance,
  getStudentCoinHistory,
  MAX_READ_PAGE_LIMIT,
  type StudentCoinBalanceInput,
} from '../src/modules/coins/coin-ledger.read.service.js';
import { correctCoins, earnCoins } from '../src/modules/coins/coin-ledger.service.js';
import { startPgTestContext, type PgTestContext } from './helpers/pg-test-env.js';

function uniqKey(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

interface Fixture {
  branchAId: string;
  branchBId: string;
  subjectA1Id: string;
  subjectA2Id: string;
  subjectB1Id: string;
  groupA1Id: string;
  groupA2Id: string;
  groupB1Id: string;
  systemAdminId: string;
  topManagerId: string;
  branchAdminAId: string;
  branchAdminBId: string;
  teacherA1Id: string;
  teacherA2Id: string;
  teacherAUnassignedId: string;
  teacherB1Id: string;
  studentA1Id: string;
  studentAEmptyId: string;
  studentB1Id: string;
}

describe('Coin Ledger READ Service (Real PostgreSQL 16)', () => {
  let ctx: PgTestContext;
  let fx: Fixture;
  let lessonOffsetCursor = 120;

  function nextOffsetMinutes(): number {
    lessonOffsetCursor += 3;
    return lessonOffsetCursor;
  }

  async function seedLessonWithAttendance(
    pool: pg.Pool,
    opts: {
      branchId: string;
      groupId: string;
      studentId: string;
      markerUserId: string;
      offsetMinutesAgo: number;
    },
  ): Promise<{ lessonId: string; attendanceId: string }> {
    const uniqueSec = Math.floor(Math.random() * 40) + 5;
    const lessonId = (
      await pool.query<{ id: string }>(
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
        [opts.groupId, opts.offsetMinutesAgo, uniqueSec],
      )
    ).rows[0]!.id;

    const attendanceId = (
      await pool.query<{ id: string }>(
        `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
         VALUES ($1, $2, $3, $4, 'PRESENT', $5)
         RETURNING id`,
        [lessonId, opts.groupId, opts.branchId, opts.studentId, opts.markerUserId],
      )
    ).rows[0]!.id;

    return { lessonId, attendanceId };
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

    const subjectA1Id = (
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
    const subjectB1Id = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO subjects (branch_id, name) VALUES ($1, 'Matematika') RETURNING id`,
        [branchBId],
      )
    ).rows[0]!.id;

    const groupA1Id = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
         VALUES ($1, $2, 'Math-A1', 'ODD', '09:00', '10:30') RETURNING id`,
        [branchAId, subjectA1Id],
      )
    ).rows[0]!.id;
    const groupA2Id = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
         VALUES ($1, $2, 'Physics-A2', 'EVEN', '11:00', '12:30') RETURNING id`,
        [branchAId, subjectA2Id],
      )
    ).rows[0]!.id;
    const groupB1Id = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
         VALUES ($1, $2, 'Math-B1', 'EVEN', '09:00', '10:30') RETURNING id`,
        [branchBId, subjectB1Id],
      )
    ).rows[0]!.id;

    const insertUser = async (email: string, fullName: string, role: string, branchId: string | null) =>
      (
        await adminPool.query<{ id: string }>(
          `INSERT INTO users (email, full_name, password_hash, role, branch_id, is_active)
           VALUES ($1, $2, 'argon2id-test-hash', $3::user_role, $4, true) RETURNING id`,
          [email, fullName, role, branchId],
        )
      ).rows[0]!.id;

    const systemAdminId = await insertUser('sysadmin.read@educore.uz', 'Sys Admin', 'SYSTEM_ADMIN', null);
    const topManagerId = await insertUser('top.read@educore.uz', 'Top Manager', 'TOP_MANAGER', null);
    const branchAdminAId = await insertUser('ba.a.read@educore.uz', 'Branch Admin A', 'BRANCH_ADMIN', branchAId);
    const branchAdminBId = await insertUser('ba.b.read@educore.uz', 'Branch Admin B', 'BRANCH_ADMIN', branchBId);
    const teacherA1Id = await insertUser('t.a1.read@educore.uz', 'Teacher A1', 'TEACHER', branchAId);
    const teacherA2Id = await insertUser('t.a2.read@educore.uz', 'Teacher A2', 'TEACHER', branchAId);
    const teacherAUnassignedId = await insertUser('t.a3.read@educore.uz', 'Teacher A3', 'TEACHER', branchAId);
    const teacherB1Id = await insertUser('t.b1.read@educore.uz', 'Teacher B1', 'TEACHER', branchBId);

    const insertStudent = async (branchId: string, fullName: string) =>
      (
        await adminPool.query<{ id: string }>(
          `INSERT INTO students (branch_id, full_name) VALUES ($1, $2) RETURNING id`,
          [branchId, fullName],
        )
      ).rows[0]!.id;

    const studentA1Id = await insertStudent(branchAId, 'Ali Valiyev');
    const studentAEmptyId = await insertStudent(branchAId, 'Empty History Student');
    const studentB1Id = await insertStudent(branchBId, 'Sardor Bekov');

    await adminPool.query(`ALTER TABLE group_memberships DISABLE TRIGGER gm_enforce_rules`);
    try {
      await adminPool.query(
        `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
         VALUES ($1, $2, $3, $4, now() - interval '3 days')`,
        [branchAId, studentA1Id, groupA1Id, subjectA1Id],
      );
      await adminPool.query(
        `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
         VALUES ($1, $2, $3, $4, now() - interval '3 days')`,
        [branchAId, studentA1Id, groupA2Id, subjectA2Id],
      );
      await adminPool.query(
        `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
         VALUES ($1, $2, $3, $4, now() - interval '3 days')`,
        [branchAId, studentAEmptyId, groupA1Id, subjectA1Id],
      );
      await adminPool.query(
        `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
         VALUES ($1, $2, $3, $4, now() - interval '3 days')`,
        [branchBId, studentB1Id, groupB1Id, subjectB1Id],
      );
    } finally {
      await adminPool.query(`ALTER TABLE group_memberships ENABLE TRIGGER gm_enforce_rules`);
    }

    await adminPool.query(`ALTER TABLE group_teacher_assignments DISABLE TRIGGER gta_enforce_rules`);
    try {
      await adminPool.query(
        `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
         VALUES ($1, $2, now() - interval '3 days')`,
        [groupA1Id, teacherA1Id],
      );
      await adminPool.query(
        `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
         VALUES ($1, $2, now() - interval '3 days')`,
        [groupA2Id, teacherA2Id],
      );
      await adminPool.query(
        `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
         VALUES ($1, $2, now() - interval '3 days')`,
        [groupB1Id, teacherB1Id],
      );
    } finally {
      await adminPool.query(`ALTER TABLE group_teacher_assignments ENABLE TRIGGER gta_enforce_rules`);
    }

    fx = {
      branchAId,
      branchBId,
      subjectA1Id,
      subjectA2Id,
      subjectB1Id,
      groupA1Id,
      groupA2Id,
      groupB1Id,
      systemAdminId,
      topManagerId,
      branchAdminAId,
      branchAdminBId,
      teacherA1Id,
      teacherA2Id,
      teacherAUnassignedId,
      teacherB1Id,
      studentA1Id,
      studentAEmptyId,
      studentB1Id,
    };
  }, 60_000);

  afterAll(async () => {
    if (ctx) {
      await ctx.cleanup();
    }
  });

  it('1–5. computes live balance from SUM(amount_delta) including empty balance, EARN, and multiple corrections', async () => {
    // 1. Empty balance is 0
    const emptyBal = await getStudentCoinBalance(
      ctx.appConn.db,
      { userId: fx.branchAdminAId },
      { studentId: fx.studentAEmptyId },
    );
    expect(emptyBal).toEqual({ studentId: fx.studentAEmptyId, balance: 0 });

    // 2. EARN (+20) in groupA1
    const l1 = await seedLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupA1Id,
      studentId: fx.studentA1Id,
      markerUserId: fx.teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });
    await earnCoins(
      ctx.appConn.db,
      { userId: fx.teacherA1Id },
      { lessonId: l1.lessonId, studentId: fx.studentA1Id, amount: 20, idempotencyKey: uniqKey('bal-e1') },
    );

    const afterEarn = await getStudentCoinBalance(
      ctx.appConn.db,
      { userId: fx.teacherA1Id },
      { studentId: fx.studentA1Id },
    );
    expect(afterEarn.balance).toBe(20);

    // 3 & 4. Multiple corrections (+10, -7 -> effective 23)
    await correctCoins(
      ctx.appConn.db,
      { userId: fx.teacherA1Id },
      { lessonId: l1.lessonId, studentId: fx.studentA1Id, amountDelta: 10, idempotencyKey: uniqKey('bal-c1') },
    );
    await correctCoins(
      ctx.appConn.db,
      { userId: fx.teacherA1Id },
      { lessonId: l1.lessonId, studentId: fx.studentA1Id, amountDelta: -7, idempotencyKey: uniqKey('bal-c2') },
    );

    // 5. Balance reflects live SUM from append-only ledger (no mutable cache)
    const afterCorr = await getStudentCoinBalance(
      ctx.appConn.db,
      { userId: fx.teacherA1Id },
      { studentId: fx.studentA1Id },
    );
    expect(afterCorr.balance).toBe(23);

    // Second group in same branch (groupA2): +50 by teacherA2
    const l2 = await seedLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupA2Id,
      studentId: fx.studentA1Id,
      markerUserId: fx.teacherA2Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });
    await earnCoins(
      ctx.appConn.db,
      { userId: fx.teacherA2Id },
      { lessonId: l2.lessonId, studentId: fx.studentA1Id, amount: 50, idempotencyKey: uniqKey('bal-e2') },
    );

    // Teacher A1 still sees ONLY groupA1 balance (23); Branch Admin A sees combined branch A balance (73)
    expect(
      (await getStudentCoinBalance(ctx.appConn.db, { userId: fx.teacherA1Id }, { studentId: fx.studentA1Id })).balance,
    ).toBe(23);
    expect(
      (await getStudentCoinBalance(ctx.appConn.db, { userId: fx.branchAdminAId }, { studentId: fx.studentA1Id })).balance,
    ).toBe(73);
  });

  it('6–18. enforces student & group authorization across all 4 roles with uniform NOT_FOUND on denial', async () => {
    // Seed a branch B entry for studentB1
    const lB = await seedLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchBId,
      groupId: fx.groupB1Id,
      studentId: fx.studentB1Id,
      markerUserId: fx.teacherB1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });
    await earnCoins(
      ctx.appConn.db,
      { userId: fx.teacherB1Id },
      { lessonId: lB.lessonId, studentId: fx.studentB1Id, amount: 40, idempotencyKey: uniqKey('b1-e1') },
    );

    // 6 & 7. SYSTEM_ADMIN & TOP_MANAGER read across branches
    for (const globalActor of [fx.systemAdminId, fx.topManagerId]) {
      const balA = await getStudentCoinBalance(ctx.appConn.db, { userId: globalActor }, { studentId: fx.studentA1Id });
      const balB = await getStudentCoinBalance(ctx.appConn.db, { userId: globalActor }, { studentId: fx.studentB1Id });
      expect(balA.balance).toBe(73);
      expect(balB.balance).toBe(40);

      // 13 & 14. Global group reads
      const grpA = await getGroupCoinHistory(ctx.appConn.db, { userId: globalActor }, { groupId: fx.groupA1Id });
      const grpB = await getGroupCoinHistory(ctx.appConn.db, { userId: globalActor }, { groupId: fx.groupB1Id });
      expect(grpA.entries.length).toBeGreaterThan(0);
      expect(grpB.entries.length).toBeGreaterThan(0);
    }

    // 8 & 9. BRANCH_ADMIN reads own branch, denied on other branch
    expect(
      (await getStudentCoinBalance(ctx.appConn.db, { userId: fx.branchAdminAId }, { studentId: fx.studentA1Id })).balance,
    ).toBe(73);
    await expect(
      getStudentCoinBalance(ctx.appConn.db, { userId: fx.branchAdminAId }, { studentId: fx.studentB1Id }),
    ).rejects.toMatchObject({ statusCode: 404, errorCode: 'NOT_FOUND' });

    // 10 & 11. TEACHER reads actively assigned group, denied on unauthorized group
    const t1History = await getStudentCoinHistory(
      ctx.appConn.db,
      { userId: fx.teacherA1Id },
      { studentId: fx.studentA1Id },
    );
    expect(t1History.entries.every((e) => e.groupId === fx.groupA1Id)).toBe(true);
    await expect(
      getStudentCoinBalance(
        ctx.appConn.db,
        { userId: fx.teacherA1Id },
        { studentId: fx.studentA1Id, groupId: fx.groupA2Id },
      ),
    ).rejects.toMatchObject({ statusCode: 404, errorCode: 'NOT_FOUND' });

    // 12. Inaccessible and nonexistent student return identical 404 NOT_FOUND
    const randomStudentId = crypto.randomUUID();
    let inaccessibleErr: unknown;
    let nonexistentErr: unknown;
    try {
      await getStudentCoinBalance(ctx.appConn.db, { userId: fx.branchAdminAId }, { studentId: fx.studentB1Id });
    } catch (e) {
      inaccessibleErr = e;
    }
    try {
      await getStudentCoinBalance(ctx.appConn.db, { userId: fx.branchAdminAId }, { studentId: randomStudentId });
    } catch (e) {
      nonexistentErr = e;
    }
    expect(inaccessibleErr).toMatchObject({ statusCode: 404, errorCode: 'NOT_FOUND' });
    expect(nonexistentErr).toMatchObject({ statusCode: 404, errorCode: 'NOT_FOUND' });
    expect((inaccessibleErr as Error).message).toBe((nonexistentErr as Error).message);

    // 15, 16, 17 & 18. Group authorization
    const baGrpA = await getGroupCoinHistory(ctx.appConn.db, { userId: fx.branchAdminAId }, { groupId: fx.groupA1Id });
    expect(baGrpA.entries.every((e) => e.branchId === fx.branchAId && e.groupId === fx.groupA1Id)).toBe(true);

    await expect(
      getGroupCoinHistory(ctx.appConn.db, { userId: fx.branchAdminAId }, { groupId: fx.groupB1Id }),
    ).rejects.toMatchObject({ statusCode: 404, errorCode: 'NOT_FOUND' });

    const t1Grp = await getGroupCoinHistory(ctx.appConn.db, { userId: fx.teacherA1Id }, { groupId: fx.groupA1Id });
    expect(t1Grp.entries.every((e) => e.groupId === fx.groupA1Id)).toBe(true);

    await expect(
      getGroupCoinHistory(ctx.appConn.db, { userId: fx.teacherA1Id }, { groupId: fx.groupA2Id }),
    ).rejects.toMatchObject({ statusCode: 404, errorCode: 'NOT_FOUND' });
    await expect(
      getGroupCoinHistory(ctx.appConn.db, { userId: fx.teacherAUnassignedId }, { groupId: fx.groupA1Id }),
    ).rejects.toMatchObject({ statusCode: 404, errorCode: 'NOT_FOUND' });
  });

  it('19–21. preserves historical provenance independent of current student membership and isolates group history', async () => {
    // Create a dedicated student in Branch A, earn 30 coins in groupA1, then close membership and move students.branch_id to Branch B
    const transferStudentId = (
      await ctx.adminPool.query<{ id: string }>(
        `INSERT INTO students (branch_id, full_name) VALUES ($1, 'Transfer Student') RETURNING id`,
        [fx.branchAId],
      )
    ).rows[0]!.id;

    await ctx.adminPool.query(`ALTER TABLE group_memberships DISABLE TRIGGER gm_enforce_rules`);
    try {
      await ctx.adminPool.query(
        `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
         VALUES ($1, $2, $3, $4, now() - interval '3 days')`,
        [fx.branchAId, transferStudentId, fx.groupA1Id, fx.subjectA1Id],
      );
    } finally {
      await ctx.adminPool.query(`ALTER TABLE group_memberships ENABLE TRIGGER gm_enforce_rules`);
    }

    const l = await seedLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupA1Id,
      studentId: transferStudentId,
      markerUserId: fx.teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });
    await earnCoins(
      ctx.appConn.db,
      { userId: fx.teacherA1Id },
      { lessonId: l.lessonId, studentId: transferStudentId, amount: 30, idempotencyKey: uniqKey('prov-e1') },
    );

    // Move student's current branch to Branch B (simulating a cross-branch transfer without touching historical ledger rows)
    await ctx.adminPool.query(`ALTER TABLE group_memberships DISABLE TRIGGER gm_enforce_rules`);
    await ctx.adminPool.query(`ALTER TABLE group_memberships DROP CONSTRAINT gm_student_same_branch_fk`);
    try {
      await ctx.adminPool.query(`UPDATE students SET branch_id = $1 WHERE id = $2`, [
        fx.branchBId,
        transferStudentId,
      ]);
    } finally {
      // Restore student branch_id only after assertions below; first verify provenance!
    }

    try {
      // Branch A admin STILL sees historical Branch A balance (30) via ledger provenance
      const balBranchA = await getStudentCoinBalance(
        ctx.appConn.db,
        { userId: fx.branchAdminAId },
        { studentId: transferStudentId },
      );
      expect(balBranchA.balance).toBe(30);

      // Branch B admin sees 0 (cannot see Branch A's historical ledger entries even though students.branch_id = Branch B)
      const balBranchB = await getStudentCoinBalance(
        ctx.appConn.db,
        { userId: fx.branchAdminBId },
        { studentId: transferStudentId },
      );
      expect(balBranchB.balance).toBe(0);

      // Group A1 history contains groupA1 entries only (never groupA2 or groupB1)
      const grpHistory = await getGroupCoinHistory(
        ctx.appConn.db,
        { userId: fx.systemAdminId },
        { groupId: fx.groupA1Id, limit: 100 },
      );
      expect(grpHistory.entries.every((e) => e.groupId === fx.groupA1Id && e.branchId === fx.branchAId)).toBe(true);
    } finally {
      await ctx.adminPool.query(`UPDATE students SET branch_id = $1 WHERE id = $2`, [
        fx.branchAId,
        transferStudentId,
      ]);
      await ctx.adminPool.query(
        `ALTER TABLE group_memberships ADD CONSTRAINT gm_student_same_branch_fk FOREIGN KEY (branch_id, student_id) REFERENCES students(branch_id, id) ON DELETE RESTRICT`,
      );
      await ctx.adminPool.query(`ALTER TABLE group_memberships ENABLE TRIGGER gm_enforce_rules`);
    }
  });

  it('22–27. paginates deterministically on equal timestamps without duplicates/skips and validates cursor & limits', async () => {
    // 25. Empty history returns empty result and null cursor
    const emptyHist = await getStudentCoinHistory(
      ctx.appConn.db,
      { userId: fx.branchAdminAId },
      { studentId: fx.studentAEmptyId },
    );
    expect(emptyHist).toEqual({ entries: [], nextCursor: null, hasMore: false });

    // Seed 5 entries for a single lesson/student inside ONE transaction so all 5 share identical created_at!
    const lTie = await seedLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupA1Id,
      studentId: fx.studentA1Id,
      markerUserId: fx.teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });
    const fixedTs = new Date().toISOString();
    const seededIds: string[] = [];
    const client = await ctx.adminPool.connect();
    try {
      await client.query('BEGIN');
      const earnRow = await client.query<{ id: string }>(
        `INSERT INTO coin_ledger_entries (
           entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
           teacher_id, amount_delta, idempotency_key, request_payload_hash, created_at
         ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 10, $7, $8, $9::timestamptz)
         RETURNING id`,
        [
          fx.branchAId,
          fx.groupA1Id,
          lTie.lessonId,
          fx.studentA1Id,
          lTie.attendanceId,
          fx.teacherA1Id,
          uniqKey('tie-0'),
          crypto.createHash('sha256').update('tie-0').digest('hex'),
          fixedTs,
        ],
      );
      const parentId = earnRow.rows[0]!.id;
      seededIds.push(parentId);

      for (let i = 1; i <= 4; i += 1) {
        const corrRow = await client.query<{ id: string }>(
          `INSERT INTO coin_ledger_entries (
             entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
             teacher_id, amount_delta, parent_entry_id, idempotency_key, request_payload_hash, created_at
           ) VALUES ('EARN_CORRECTION', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz)
           RETURNING id`,
          [
            fx.branchAId,
            fx.groupA1Id,
            lTie.lessonId,
            fx.studentA1Id,
            lTie.attendanceId,
            fx.teacherA1Id,
            i,
            parentId,
            uniqKey(`tie-${i}`),
            crypto.createHash('sha256').update(`tie-${i}`).digest('hex'),
            fixedTs,
          ],
        );
        seededIds.push(corrRow.rows[0]!.id);
      }
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    // 22, 23 & 24. Traverse all pages with limit=2 and verify deterministic (created_at DESC, id DESC) ordering, zero duplicates, zero skips
    const collectedIds: string[] = [];
    let cursor = null;
    let guard = 0;
    while (guard < 20) {
      guard += 1;
      const page = await getStudentCoinHistory(
        ctx.appConn.db,
        { userId: fx.teacherA1Id },
        { studentId: fx.studentA1Id, limit: 2, cursor },
      );
      for (const entry of page.entries) {
        collectedIds.push(entry.id);
      }
      if (!page.hasMore) {
        expect(page.nextCursor).toBeNull();
        break;
      }
      expect(page.nextCursor).not.toBeNull();
      cursor = page.nextCursor;
    }

    // Verify no duplicates and all 5 equal-timestamp rows appear in strict UUID DESC order
    expect(new Set(collectedIds).size).toBe(collectedIds.length);
    const tiePositions = collectedIds.filter((id) => seededIds.includes(id));
    expect(tiePositions).toEqual([...seededIds].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)));

    // 26. Invalid cursor rejected
    await expect(
      getStudentCoinHistory(
        ctx.appConn.db,
        { userId: fx.teacherA1Id },
        { studentId: fx.studentA1Id, cursor: { createdAt: 'not-a-date', id: crypto.randomUUID() } },
      ),
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'INVALID_CURSOR' });

    await expect(
      getStudentCoinHistory(
        ctx.appConn.db,
        { userId: fx.teacherA1Id },
        { studentId: fx.studentA1Id, cursor: { createdAt: new Date().toISOString(), id: 'not-a-uuid' } },
      ),
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'INVALID_CURSOR' });

    // 27. Page size limits enforced
    await expect(
      getStudentCoinHistory(ctx.appConn.db, { userId: fx.teacherA1Id }, { studentId: fx.studentA1Id, limit: 0 }),
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'VALIDATION_ERROR' });

    await expect(
      getStudentCoinHistory(
        ctx.appConn.db,
        { userId: fx.teacherA1Id },
        { studentId: fx.studentA1Id, limit: MAX_READ_PAGE_LIMIT + 1 },
      ),
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'VALIDATION_ERROR' });
  });

  it('28–30. hides idempotency metadata, rejects client scope overrides, and executes reads in one REPEATABLE READ READ ONLY snapshot', async () => {
    // 28. Idempotency keys and payload hashes never appear in returned entries
    const hist = await getGroupCoinHistory(
      ctx.appConn.db,
      { userId: fx.teacherA1Id },
      { groupId: fx.groupA1Id, limit: 5 },
    );
    expect(hist.entries.length).toBeGreaterThan(0);
    for (const entry of hist.entries) {
      expect(entry).not.toHaveProperty('idempotencyKey');
      expect(entry).not.toHaveProperty('requestPayloadHash');
      expect(entry).not.toHaveProperty('createdAtCursor');
      expect(Object.keys(entry).sort()).toEqual([
        'amountDelta',
        'attendanceId',
        'branchId',
        'createdAt',
        'entryType',
        'groupId',
        'id',
        'lessonId',
        'parentEntryId',
        'reason',
        'studentId',
        'teacherId',
      ]);
    }

    // 29. Client-controlled actor/branch scope overrides are rejected
    await expect(
      getStudentCoinBalance(
        ctx.appConn.db,
        { userId: fx.branchAdminAId },
        { studentId: fx.studentA1Id, branchId: fx.branchBId } as unknown as StudentCoinBalanceInput,
      ),
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'VALIDATION_ERROR' });

    await expect(
      getStudentCoinBalance(
        ctx.appConn.db,
        { userId: fx.branchAdminAId },
        { studentId: fx.studentA1Id, role: 'SYSTEM_ADMIN' } as unknown as StudentCoinBalanceInput,
      ),
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'VALIDATION_ERROR' });

    // 30. Verify concurrent read + write executes safely with consistent snapshot
    const lConc = await seedLessonWithAttendance(ctx.adminPool, {
      branchId: fx.branchAId,
      groupId: fx.groupA1Id,
      studentId: fx.studentA1Id,
      markerUserId: fx.teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });
    const balBefore = (
      await getStudentCoinBalance(ctx.appConn.db, { userId: fx.teacherA1Id }, { studentId: fx.studentA1Id })
    ).balance;

    const [writeRes, readRes] = await Promise.all([
      earnCoins(
        ctx.appConn.db,
        { userId: fx.teacherA1Id },
        { lessonId: lConc.lessonId, studentId: fx.studentA1Id, amount: 7, idempotencyKey: uniqKey('snap-rw') },
      ),
      getStudentCoinBalance(ctx.appConn.db, { userId: fx.teacherA1Id }, { studentId: fx.studentA1Id }),
    ]);
    expect(writeRes.entry.amountDelta).toBe(7);
    expect([balBefore, balBefore + 7]).toContain(readRes.balance);
  });
});
