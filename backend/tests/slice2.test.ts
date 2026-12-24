import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createFirstSystemAdmin } from '../src/cli/create-admin.js';
import { loadEnv } from '../src/config/env.js';
import { startPgTestContext, type PgTestContext } from './helpers/pg-test-env.js';

const ALLOWED_ORIGIN = 'http://localhost:5173';

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  const first = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  if (!first) throw new Error('Missing Set-Cookie header');
  return first.split(';')[0] ?? '';
}

function randomPassword(): string {
  return `P@${crypto.randomBytes(12).toString('hex')}`;
}

function tashkentDateOffset(daysOffset: number): string {
  const now = new Date();
  const tashkentMs = now.getTime() + 5 * 60 * 60 * 1000 + daysOffset * 24 * 60 * 60 * 1000;
  return new Date(tashkentMs).toISOString().slice(0, 10);
}

describe('EduCore Slice 2 — Academics, Schedules, Direct-SQL Invariants & Concurrency (Real PostgreSQL 16)', () => {
  let pgCtx: PgTestContext;
  let app: FastifyInstance;

  const adminEmail = 'sysadmin.s2@educore.uz';
  const adminPassword = randomPassword();
  const topManagerEmail = 'top.manager.s2@educore.uz';
  const topManagerPassword = randomPassword();
  const branchAdminAEmail = 'ba.a.s2@educore.uz';
  const branchAdminAPassword = randomPassword();
  const teacher1Email = 'teacher1.s2@educore.uz';
  const teacher1Password = randomPassword();
  const teacher2Email = 'teacher2.s2@educore.uz';
  const teacher2Password = randomPassword();

  let branchAId = '';
  let branchBId = '';
  let teacher1Id = '';
  let teacher2Id = '';
  let mathSubjectId = '';
  let englishSubjectId = '';
  let groupA1Id = '';
  let groupA2Id = '';
  let groupAEngId = '';
  let groupB1Id = '';
  let studentA1Id = '';
  let studentB1Id = '';

  beforeAll(async () => {
    pgCtx = await startPgTestContext();
    const env = loadEnv({
      NODE_ENV: 'test',
      DATABASE_URL: pgCtx.appDatabaseUrl,
      ADMIN_DATABASE_URL: pgCtx.adminDatabaseUrl,
      ALLOWED_ORIGINS: ALLOWED_ORIGIN,
      COOKIE_SECURE: 'false',
      LOGIN_RATE_LIMIT_IP_MAX: '100',
      LOGIN_RATE_LIMIT_EMAIL_MAX: '50',
      LOGIN_RATE_LIMIT_WINDOW_MS: '60000',
    });

    app = await buildApp({ db: pgCtx.appConn.db, env, logger: false });

    await createFirstSystemAdmin(pgCtx.appConn.db, {
      email: adminEmail,
      fullName: 'Slice 2 Admin',
      password: adminPassword,
    });

    const adminCookie = await loginAs(adminEmail, adminPassword);

    const bA = await app.inject({
      method: 'POST',
      url: '/api/branches',
      headers: { origin: ALLOWED_ORIGIN, cookie: adminCookie },
      payload: { name: 'Chilonzor S2' },
    });
    branchAId = bA.json().branch.id;

    const bB = await app.inject({
      method: 'POST',
      url: '/api/branches',
      headers: { origin: ALLOWED_ORIGIN, cookie: adminCookie },
      payload: { name: 'Yunusobod S2' },
    });
    branchBId = bB.json().branch.id;

    const createUser = async (payload: Record<string, unknown>) => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/users',
        headers: { origin: ALLOWED_ORIGIN, cookie: adminCookie },
        payload,
      });
      expect(res.statusCode).toBe(201);
      return res.json().user.id as string;
    };

    await createUser({
      email: topManagerEmail,
      fullName: 'Bosh Menejer S2',
      password: topManagerPassword,
      role: 'TOP_MANAGER',
    });
    await createUser({
      email: branchAdminAEmail,
      fullName: 'Filial Admin A',
      password: branchAdminAPassword,
      role: 'BRANCH_ADMIN',
      branchId: branchAId,
    });
    teacher1Id = await createUser({
      email: teacher1Email,
      fullName: 'Ustoz Bir',
      password: teacher1Password,
      role: 'TEACHER',
      branchId: branchAId,
    });
    teacher2Id = await createUser({
      email: teacher2Email,
      fullName: 'Ustoz Ikki',
      password: teacher2Password,
      role: 'TEACHER',
      branchId: branchAId,
    });
  });

  afterAll(async () => {
    await app?.close();
    await pgCtx?.cleanup();
  });

  async function loginAs(email: string, password: string): Promise<string> {
    app.loginRateLimiter.clear();
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: ALLOWED_ORIGIN },
      payload: { email, password },
    });
    expect(res.statusCode).toBe(200);
    return extractCookie(res.headers['set-cookie']);
  }

  it('enforces role permissions for subjects, groups, students, and lessons', async () => {
    const topManagerCookie = await loginAs(topManagerEmail, topManagerPassword);
    const branchACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);
    const teacher1Cookie = await loginAs(teacher1Email, teacher1Password);

    // Subjects are branch-specific: BRANCH_ADMIN manages own branch only; TEACHER denied
    const mathRes = await app.inject({
      method: 'POST',
      url: '/api/subjects',
      headers: { origin: ALLOWED_ORIGIN, cookie: branchACookie },
      payload: { branchId: branchAId, name: 'Matematika' },
    });
    expect(mathRes.statusCode).toBe(201);
    mathSubjectId = mathRes.json().subject.id;

    const engRes = await app.inject({
      method: 'POST',
      url: '/api/subjects',
      headers: { origin: ALLOWED_ORIGIN, cookie: topManagerCookie },
      payload: { branchId: branchAId, name: 'Ingliz tili' },
    });
    expect(engRes.statusCode).toBe(201);
    englishSubjectId = engRes.json().subject.id;

    // Same subject name is allowed in a different branch
    const branchBMathRes = await app.inject({
      method: 'POST',
      url: '/api/subjects',
      headers: { origin: ALLOWED_ORIGIN, cookie: topManagerCookie },
      payload: { branchId: branchBId, name: 'Matematika' },
    });
    expect(branchBMathRes.statusCode).toBe(201);
    const branchBMathSubjectId = branchBMathRes.json().subject.id as string;

    // BRANCH_ADMIN cannot create subjects in another branch
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/subjects',
          headers: { origin: ALLOWED_ORIGIN, cookie: branchACookie },
          payload: { branchId: branchBId, name: 'Fizika' },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/subjects',
          headers: { origin: ALLOWED_ORIGIN, cookie: teacher1Cookie },
          payload: { branchId: branchAId, name: 'Kimyo' },
        })
      ).statusCode,
    ).toBe(403);

    // Groups: BRANCH_ADMIN own branch allowed, other branch denied; TEACHER denied
    const gA1 = await app.inject({
      method: 'POST',
      url: '/api/groups',
      headers: { origin: ALLOWED_ORIGIN, cookie: branchACookie },
      payload: {
        branchId: branchAId,
        subjectId: mathSubjectId,
        name: 'Matematika-1',
        scheduleDays: 'ODD',
        startTime: '09:00',
        endTime: '10:30',
      },
    });
    expect(gA1.statusCode).toBe(201);
    groupA1Id = gA1.json().group.id;

    const gA2 = await app.inject({
      method: 'POST',
      url: '/api/groups',
      headers: { origin: ALLOWED_ORIGIN, cookie: branchACookie },
      payload: {
        branchId: branchAId,
        subjectId: mathSubjectId,
        name: 'Matematika-2',
        scheduleDays: 'ODD',
        startTime: '09:00',
        endTime: '10:30',
      },
    });
    expect(gA2.statusCode).toBe(201);
    groupA2Id = gA2.json().group.id;

    const gAEng = await app.inject({
      method: 'POST',
      url: '/api/groups',
      headers: { origin: ALLOWED_ORIGIN, cookie: branchACookie },
      payload: {
        branchId: branchAId,
        subjectId: englishSubjectId,
        name: 'Ingliz-1',
        scheduleDays: 'ODD',
        startTime: '10:30',
        endTime: '12:00',
      },
    });
    expect(gAEng.statusCode).toBe(201);
    groupAEngId = gAEng.json().group.id;

    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/groups',
          headers: { origin: ALLOWED_ORIGIN, cookie: branchACookie },
          payload: {
            branchId: branchBId,
            subjectId: mathSubjectId,
            name: 'Boshqa filial',
            scheduleDays: 'EVEN',
            startTime: '14:00',
            endTime: '15:30',
          },
        })
      ).statusCode,
    ).toBe(403);

    const gB1 = await app.inject({
      method: 'POST',
      url: '/api/groups',
      headers: { origin: ALLOWED_ORIGIN, cookie: topManagerCookie },
      payload: {
        branchId: branchBId,
        subjectId: branchBMathSubjectId,
        name: 'Yunusobod Math-1',
        scheduleDays: 'EVEN',
        startTime: '14:00',
        endTime: '15:30',
      },
    });
    expect(gB1.statusCode).toBe(201);
    groupB1Id = gB1.json().group.id;

    // Students
    const sA1 = await app.inject({
      method: 'POST',
      url: '/api/students',
      headers: { origin: ALLOWED_ORIGIN, cookie: branchACookie },
      payload: { branchId: branchAId, fullName: 'Ali Valiyev' },
    });
    expect(sA1.statusCode).toBe(201);
    studentA1Id = sA1.json().student.id;

    const sB1 = await app.inject({
      method: 'POST',
      url: '/api/students',
      headers: { origin: ALLOWED_ORIGIN, cookie: topManagerCookie },
      payload: { branchId: branchBId, fullName: 'Vali Aliyev' },
    });
    expect(sB1.statusCode).toBe(201);
    studentB1Id = sB1.json().student.id;

    // TEACHER cannot create students or lessons
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/students',
          headers: { origin: ALLOWED_ORIGIN, cookie: teacher1Cookie },
          payload: { branchId: branchAId, fullName: 'Ruxsatsiz' },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/groups/${groupA1Id}/lessons/generate`,
          headers: { origin: ALLOWED_ORIGIN, cookie: teacher1Cookie },
          payload: { fromDate: tashkentDateOffset(1), toDate: tashkentDateOffset(7) },
        })
      ).statusCode,
    ).toBe(403);

    // BRANCH_ADMIN cannot generate lessons in another branch
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/groups/${groupB1Id}/lessons/generate`,
          headers: { origin: ALLOWED_ORIGIN, cookie: branchACookie },
          payload: { fromDate: tashkentDateOffset(1), toDate: tashkentDateOffset(7) },
        })
      ).statusCode,
    ).toBe(403);
  });

  it('enforces direct-SQL invariants as educore_app (same-branch membership, no backdating, close-only update, no delete, immutability, lock & terminal statuses)', async () => {
    const appPool = pgCtx.appConn.pool;
    const yesterdayIso = `${tashkentDateOffset(-1)}T10:00:00+05:00`;
    const todayStartIso = `${tashkentDateOffset(0)}T00:00:00+05:00`;
    const futureCloseIso = `${tashkentDateOffset(30)}T23:59:00+05:00`;

    // 1. Cross-branch membership MUST fail in PostgreSQL as educore_app
    await expect(
      appPool.query(
        `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
         VALUES ($1, $2, $3, $4, $5)`,
        [branchAId, studentB1Id, groupA1Id, mathSubjectId, todayStartIso],
      ),
    ).rejects.toMatchObject({ code: '23503' });

    // 2. Backdating membership & teacher assignment MUST fail for ALL runtime paths (API, educore_app SQL, and even adminPool SQL)
    const branchACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/groups/${groupA1Id}/memberships`,
          headers: { origin: ALLOWED_ORIGIN, cookie: branchACookie },
          payload: { studentId: studentA1Id, effectiveFrom: yesterdayIso },
        })
      ).statusCode,
    ).toBe(400);

    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/groups/${groupA1Id}/teacher-assignments`,
          headers: { origin: ALLOWED_ORIGIN, cookie: branchACookie },
          payload: { teacherId: teacher1Id, effectiveFrom: yesterdayIso },
        })
      ).statusCode,
    ).toBe(400);

    await expect(
      appPool.query(
        `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
         VALUES ($1, $2, $3, $4, $5)`,
        [branchAId, studentA1Id, groupA1Id, mathSubjectId, yesterdayIso],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    await expect(
      pgCtx.adminPool.query(
        `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
         VALUES ($1, $2, $3, $4, $5)`,
        [branchAId, studentA1Id, groupA1Id, mathSubjectId, yesterdayIso],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    await expect(
      appPool.query(
        `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
         VALUES ($1, $2, $3)`,
        [groupA1Id, teacher1Id, yesterdayIso],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    await expect(
      pgCtx.adminPool.query(
        `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
         VALUES ($1, $2, $3)`,
        [groupA1Id, teacher1Id, yesterdayIso],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    // 3. Valid membership insert + close-only UPDATE rules as educore_app
    const memRes = await appPool.query<{ id: string }>(
      `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [branchAId, studentA1Id, groupA1Id, mathSubjectId, todayStartIso],
    );
    const memId = memRes.rows[0]!.id;

    // Cannot update effective_from
    await expect(
      appPool.query(
        `UPDATE group_memberships SET effective_from = now() + interval '1 day' WHERE id = $1`,
        [memId],
      ),
    ).rejects.toMatchObject({ code: '55000' });

    // Cannot close with effective_to in the past
    await expect(
      appPool.query(
        `UPDATE group_memberships SET effective_to = now() - interval '1 minute' WHERE id = $1`,
        [memId],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    // Cannot DELETE membership
    await expect(appPool.query(`DELETE FROM group_memberships WHERE id = $1`, [memId])).rejects.toThrow();

    // Closing with future effective_to succeeds, and once closed cannot be modified again
    await appPool.query(`UPDATE group_memberships SET effective_to = $1 WHERE id = $2`, [
      futureCloseIso,
      memId,
    ]);
    await expect(
      appPool.query(`UPDATE group_memberships SET effective_to = now() + interval '40 days' WHERE id = $1`, [
        memId,
      ]),
    ).rejects.toMatchObject({ code: '55000' });

    // 4. Group branch_id and subject_id immutability as educore_app
    await expect(
      appPool.query(`UPDATE groups SET branch_id = $1 WHERE id = $2`, [branchBId, groupA1Id]),
    ).rejects.toMatchObject({ code: '55000' });
    await expect(
      appPool.query(`UPDATE groups SET subject_id = $1 WHERE id = $2`, [englishSubjectId, groupA1Id]),
    ).rejects.toMatchObject({ code: '55000' });

    // 5. Lesson lock deadline (scheduled_end_at + 24 hours) & terminal status rules as educore_app
    // Seed a locked past lesson (today - 2 days, > 24h after scheduled_end_at) using adminPool (test setup only!)
    const lockedDate = tashkentDateOffset(-2);
    const lockedLessonRes = await pgCtx.adminPool.query<{ id: string }>(
      `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [groupA1Id, lockedDate, `${lockedDate}T09:00:00+05:00`, `${lockedDate}T10:30:00+05:00`],
    );
    const lockedLessonId = lockedLessonRes.rows[0]!.id;

    await expect(
      appPool.query(`UPDATE lessons SET status = 'COMPLETED' WHERE id = $1`, [lockedLessonId]),
    ).rejects.toMatchObject({ code: '55000' });

    // Seed a lesson within the 24-hour post-end window (today): still editable!
    const editableDate = tashkentDateOffset(0);
    const editableLessonRes = await pgCtx.adminPool.query<{ id: string }>(
      `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [groupA1Id, editableDate, `${editableDate}T09:00:00+05:00`, `${editableDate}T10:30:00+05:00`],
    );
    const yesterdayLessonId = editableLessonRes.rows[0]!.id;

    // Lesson date and group_id are immutable
    await expect(
      appPool.query(`UPDATE lessons SET group_id = $1 WHERE id = $2`, [groupA2Id, yesterdayLessonId]),
    ).rejects.toMatchObject({ code: '55000' });

    // Transition SCHEDULED -> COMPLETED succeeds, then COMPLETED is final
    await appPool.query(`UPDATE lessons SET status = 'COMPLETED' WHERE id = $1`, [yesterdayLessonId]);
    await expect(
      appPool.query(`UPDATE lessons SET status = 'CANCELLED' WHERE id = $1`, [yesterdayLessonId]),
    ).rejects.toMatchObject({ code: '55000' });

    // No DELETE on lessons
    await expect(appPool.query(`DELETE FROM lessons WHERE id = $1`, [yesterdayLessonId])).rejects.toThrow();

    // 6. CANCELLED / RESCHEDULED lessons do NOT block time slots, and back-to-back is allowed
    const futureDate = tashkentDateOffset(10);
    const slotLessonRes = await appPool.query<{ id: string }>(
      `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [groupA1Id, futureDate, `${futureDate}T09:00:00+05:00`, `${futureDate}T10:30:00+05:00`],
    );
    await appPool.query(`UPDATE lessons SET status = 'CANCELLED' WHERE id = $1`, [
      slotLessonRes.rows[0]!.id,
    ]);

    // Reusing the exact same slot succeeds because previous lesson is CANCELLED
    await appPool.query(
      `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
       VALUES ($1, $2, $3, $4)`,
      [groupA1Id, futureDate, `${futureDate}T09:00:00+05:00`, `${futureDate}T10:30:00+05:00`],
    );

    // Adjacent back-to-back slot 10:30-12:00 succeeds
    await appPool.query(
      `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
       VALUES ($1, $2, $3, $4)`,
      [groupA1Id, futureDate, `${futureDate}T10:30:00+05:00`, `${futureDate}T12:00:00+05:00`],
    );
  });

  it('generates lessons from ODD/EVEN schedule and updates only future unstarted lessons on schedule change', async () => {
    const branchACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);
    const fromDate = tashkentDateOffset(20);
    const toDate = tashkentDateOffset(27);

    const genRes = await app.inject({
      method: 'POST',
      url: `/api/groups/${groupAEngId}/lessons/generate`,
      headers: { origin: ALLOWED_ORIGIN, cookie: branchACookie },
      payload: { fromDate, toDate },
    });
    expect(genRes.statusCode).toBe(201);
    const generated = genRes.json().items as Array<{ id: string; lessonDate: string }>;
    expect(generated.length).toBeGreaterThanOrEqual(3);

    // Seed a past lesson on groupAEngId via adminPool to verify schedule change does NOT touch past lessons
    const pastDate = tashkentDateOffset(-1);
    const pastLessonRes = await pgCtx.adminPool.query<{ id: string }>(
      `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [groupAEngId, pastDate, `${pastDate}T10:30:00+05:00`, `${pastDate}T12:00:00+05:00`],
    );
    const pastLessonId = pastLessonRes.rows[0]!.id;

    // Change group schedule to 11:00 - 12:30
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/groups/${groupAEngId}`,
      headers: { origin: ALLOWED_ORIGIN, cookie: branchACookie },
      payload: { startTime: '11:00', endTime: '12:30' },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().updatedFutureLessons).toBe(generated.length);

    // Verify past lesson kept 10:30
    const checkPast = await pgCtx.appConn.pool.query<{ start_hhmm: string }>(
      `SELECT to_char(scheduled_start_at AT TIME ZONE 'Asia/Tashkent', 'HH24:MI') AS start_hhmm
       FROM lessons WHERE id = $1`,
      [pastLessonId],
    );
    expect(checkPast.rows[0]?.start_hhmm).toBe('10:30');

    // Verify future generated lesson moved to 11:00
    const checkFuture = await pgCtx.appConn.pool.query<{ start_hhmm: string }>(
      `SELECT to_char(scheduled_start_at AT TIME ZONE 'Asia/Tashkent', 'HH24:MI') AS start_hhmm
       FROM lessons WHERE id = $1`,
      [generated[0]!.id],
    );
    expect(checkFuture.rows[0]?.start_hhmm).toBe('11:00');
  });

  it('prevents concurrent teacher-overlap, student-overlap, and same-subject membership races in PostgreSQL', async () => {
    const appPool = pgCtx.appConn.pool;
    const todayStartIso = `${tashkentDateOffset(0)}T00:00:00+05:00`;

    // Assign teacher1 to both groupA1Id and groupA2Id (currently no overlapping future lessons on day +40)
    await appPool.query(
      `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
       VALUES ($1, $2, $3)`,
      [groupA1Id, teacher1Id, todayStartIso],
    );
    await appPool.query(
      `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
       VALUES ($1, $2, $3)`,
      [groupA2Id, teacher1Id, todayStartIso],
    );

    // 1. Concurrent overlapping lesson inserts for two groups sharing teacher1
    const raceDate1 = tashkentDateOffset(40);
    const runTx = async (sql: string, params: unknown[]) => {
      const client = new pg.Client({ connectionString: pgCtx.appDatabaseUrl });
      await client.connect();
      try {
        await client.query('BEGIN');
        await client.query(sql, params);
        await client.query('COMMIT');
        return { ok: true as const };
      } catch (err) {
        await client.query('ROLLBACK');
        return { ok: false as const, code: (err as { code?: string }).code };
      } finally {
        await client.end();
      }
    };

    const teacherRace = await Promise.all([
      runTx(
        `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
         VALUES ($1, $2, $3, $4)`,
        [groupA1Id, raceDate1, `${raceDate1}T14:00:00+05:00`, `${raceDate1}T15:30:00+05:00`],
      ),
      runTx(
        `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
         VALUES ($1, $2, $3, $4)`,
        [groupA2Id, raceDate1, `${raceDate1}T14:30:00+05:00`, `${raceDate1}T16:00:00+05:00`],
      ),
    ]);

    expect(teacherRace.filter((r) => r.ok).length).toBe(1);
    expect(teacherRace.filter((r) => !r.ok && r.code === '23P01').length).toBe(1);

    // 2. Concurrent overlapping lesson inserts for two different-subject groups sharing studentA1Id
    // Enroll studentA1Id in groupAEngId (different subject) and assign teacher2 to groupAEngId
    await appPool.query(
      `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
       VALUES ($1, $2, $3)`,
      [groupAEngId, teacher2Id, todayStartIso],
    );
    await appPool.query(
      `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
       VALUES ($1, $2, $3, $4, $5)`,
      [branchAId, studentA1Id, groupAEngId, englishSubjectId, todayStartIso],
    );

    const raceDate2 = tashkentDateOffset(15); // within studentA1Id's open membership in groupA1Id (closed at +30)
    const studentRace = await Promise.all([
      runTx(
        `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
         VALUES ($1, $2, $3, $4)`,
        [groupA1Id, raceDate2, `${raceDate2}T16:00:00+05:00`, `${raceDate2}T17:30:00+05:00`],
      ),
      runTx(
        `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
         VALUES ($1, $2, $3, $4)`,
        [groupAEngId, raceDate2, `${raceDate2}T16:30:00+05:00`, `${raceDate2}T18:00:00+05:00`],
      ),
    ]);

    expect(studentRace.filter((r) => r.ok).length).toBe(1);
    expect(studentRace.filter((r) => !r.ok && r.code === '23P01').length).toBe(1);

    // 3. Concurrent same-subject enrollment race for a fresh student in Branch A
    const freshStudent = await appPool.query<{ id: string }>(
      `INSERT INTO students (branch_id, full_name) VALUES ($1, 'Sarvar Karimov') RETURNING id`,
      [branchAId],
    );
    const freshStudentId = freshStudent.rows[0]!.id;

    const sameSubjectRace = await Promise.all([
      runTx(
        `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
         VALUES ($1, $2, $3, $4, $5)`,
        [branchAId, freshStudentId, groupA1Id, mathSubjectId, todayStartIso],
      ),
      runTx(
        `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
         VALUES ($1, $2, $3, $4, $5)`,
        [branchAId, freshStudentId, groupA2Id, mathSubjectId, todayStartIso],
      ),
    ]);

    expect(sameSubjectRace.filter((r) => r.ok).length).toBe(1);
    expect(sameSubjectRace.filter((r) => !r.ok && r.code === '23P01').length).toBe(1);
  });
});
