import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { hashPassword } from '../src/security/password.js';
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

function uniqKey(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

describe('EduCore — Coin Ledger HTTP API (Real PostgreSQL 16)', () => {
  let pgCtx: PgTestContext;
  let app: FastifyInstance;

  const sysAdminEmail = 'sysadmin.coins@educore.uz';
  const sysAdminPassword = randomPassword();
  const topManagerEmail = 'top.coins@educore.uz';
  const topManagerPassword = randomPassword();
  const branchAdminAEmail = 'ba.a.coins@educore.uz';
  const branchAdminAPassword = randomPassword();
  const teacherA1Email = 'teacher.a1.coins@educore.uz';
  const teacherA1Password = randomPassword();
  const teacherBEmail = 'teacher.b.coins@educore.uz';
  const teacherBPassword = randomPassword();

  let branchAId = '';
  let branchBId = '';
  let groupAId = '';
  let groupBId = '';
  let teacherA1Id = '';
  let teacherBId = '';
  let studentA1Id = '';
  let studentA2Id = '';
  let studentBId = '';

  let sysAdminCookie = '';
  let topManagerCookie = '';
  let branchAdminACookie = '';
  let teacherA1Cookie = '';
  let teacherBCookie = '';

  let lessonOffsetCursor = 120;
  function nextOffsetMinutes(): number {
    lessonOffsetCursor += 3;
    return lessonOffsetCursor;
  }

  async function loginAs(email: string, password: string): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: ALLOWED_ORIGIN },
      payload: { email, password },
    });
    expect(res.statusCode).toBe(200);
    return extractCookie(res.headers['set-cookie']);
  }

  async function seedLessonWithAttendance(opts: {
    branchId: string;
    groupId: string;
    studentId?: string;
    markerUserId?: string;
    offsetMinutesAgo: number;
  }): Promise<{ lessonId: string; attendanceId: string | null }> {
    const uniqueSec = Math.floor(Math.random() * 40) + 5;
    const lessonRes = await pgCtx.adminPool.query<{ id: string }>(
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
    );
    const lessonId = lessonRes.rows[0]!.id;

    let attendanceId: string | null = null;
    if (opts.studentId && opts.markerUserId) {
      const attRes = await pgCtx.adminPool.query<{ id: string }>(
        `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
         VALUES ($1, $2, $3, $4, 'PRESENT', $5)
         RETURNING id`,
        [lessonId, opts.groupId, opts.branchId, opts.studentId, opts.markerUserId],
      );
      attendanceId = attRes.rows[0]!.id;
    }

    return { lessonId, attendanceId };
  }

  beforeAll(async () => {
    pgCtx = await startPgTestContext();
    pgCtx.adminPool.on('error', () => undefined);
    pgCtx.appConn.pool.on('error', () => undefined);

    const env = loadEnv({
      NODE_ENV: 'test',
      DATABASE_URL: pgCtx.appDatabaseUrl,
      ALLOWED_ORIGINS: ALLOWED_ORIGIN,
      COOKIE_SECURE: 'false',
    });
    app = await buildApp({ db: pgCtx.appConn.db, env, logger: false });
    await app.ready();

    const { adminPool } = pgCtx;
    branchAId = (
      await adminPool.query<{ id: string }>(`INSERT INTO branches (name) VALUES ('Chilonzor') RETURNING id`)
    ).rows[0]!.id;
    branchBId = (
      await adminPool.query<{ id: string }>(`INSERT INTO branches (name) VALUES ('Yunusobod') RETURNING id`)
    ).rows[0]!.id;

    const subjectAId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO subjects (branch_id, name) VALUES ($1, 'Matematika') RETURNING id`,
        [branchAId],
      )
    ).rows[0]!.id;
    const subjectBId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO subjects (branch_id, name) VALUES ($1, 'Matematika') RETURNING id`,
        [branchBId],
      )
    ).rows[0]!.id;

    groupAId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
         VALUES ($1, $2, 'Math-A1', 'ODD', '09:00', '10:30') RETURNING id`,
        [branchAId, subjectAId],
      )
    ).rows[0]!.id;
    groupBId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
         VALUES ($1, $2, 'Math-B1', 'EVEN', '09:00', '10:30') RETURNING id`,
        [branchBId, subjectBId],
      )
    ).rows[0]!.id;

    const createUser = async (
      email: string,
      fullName: string,
      password: string,
      role: string,
      branchId: string | null,
    ) => {
      const passwordHash = await hashPassword(password);
      const res = await adminPool.query<{ id: string }>(
        `INSERT INTO users (email, full_name, password_hash, role, branch_id, is_active)
         VALUES ($1, $2, $3, $4::user_role, $5, true)
         RETURNING id`,
        [email, fullName, passwordHash, role, branchId],
      );
      return res.rows[0]!.id;
    };

    await createUser(sysAdminEmail, 'Sys Admin', sysAdminPassword, 'SYSTEM_ADMIN', null);
    await createUser(topManagerEmail, 'Top Manager', topManagerPassword, 'TOP_MANAGER', null);
    await createUser(branchAdminAEmail, 'Branch Admin A', branchAdminAPassword, 'BRANCH_ADMIN', branchAId);
    teacherA1Id = await createUser(teacherA1Email, 'Teacher A1', teacherA1Password, 'TEACHER', branchAId);
    teacherBId = await createUser(teacherBEmail, 'Teacher B', teacherBPassword, 'TEACHER', branchBId);

    studentA1Id = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO students (branch_id, full_name) VALUES ($1, 'Ali Valiyev') RETURNING id`,
        [branchAId],
      )
    ).rows[0]!.id;
    studentA2Id = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO students (branch_id, full_name) VALUES ($1, 'Vali Aliyev') RETURNING id`,
        [branchAId],
      )
    ).rows[0]!.id;
    studentBId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO students (branch_id, full_name) VALUES ($1, 'Sardor Bekov') RETURNING id`,
        [branchBId],
      )
    ).rows[0]!.id;

    await adminPool.query(`ALTER TABLE group_memberships DISABLE TRIGGER gm_enforce_rules`);
    try {
      for (const sid of [studentA1Id, studentA2Id]) {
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
        [groupBId, teacherBId],
      );
    } finally {
      await adminPool.query(`ALTER TABLE group_teacher_assignments ENABLE TRIGGER gta_enforce_rules`);
    }

    sysAdminCookie = await loginAs(sysAdminEmail, sysAdminPassword);
    topManagerCookie = await loginAs(topManagerEmail, topManagerPassword);
    branchAdminACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);
    teacherA1Cookie = await loginAs(teacherA1Email, teacherA1Password);
    teacherBCookie = await loginAs(teacherBEmail, teacherBPassword);
  }, 60_000);

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    if (pgCtx) {
      await pgCtx.cleanup();
    }
  });

  it('1, 2 & 3. enforces authentication, TEACHER-only role guard, and authorized EARN creation', async () => {
    const l = await seedLessonWithAttendance({
      branchId: branchAId,
      groupId: groupAId,
      studentId: studentA1Id,
      markerUserId: teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });

    // 1. Unauthenticated rejected (401)
    const unauth = await app.inject({
      method: 'POST',
      url: '/api/coins/earn',
      headers: { origin: ALLOWED_ORIGIN, 'idempotency-key': uniqKey('unauth') },
      payload: { lessonId: l.lessonId, studentId: studentA1Id, amount: 10 },
    });
    expect(unauth.statusCode).toBe(401);

    // 2. Non-TEACHER roles rejected (403)
    for (const cookie of [sysAdminCookie, topManagerCookie, branchAdminACookie]) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/coins/earn',
        headers: { origin: ALLOWED_ORIGIN, cookie, 'idempotency-key': uniqKey('non-teacher') },
        payload: { lessonId: l.lessonId, studentId: studentA1Id, amount: 10 },
      });
      expect(res.statusCode).toBe(403);
    }

    // 3. Active authenticated TEACHER succeeds (201)
    const ok = await app.inject({
      method: 'POST',
      url: '/api/coins/earn',
      headers: {
        origin: ALLOWED_ORIGIN,
        cookie: teacherA1Cookie,
        'idempotency-key': uniqKey('auth-earn'),
      },
      payload: { lessonId: l.lessonId, studentId: studentA1Id, amount: 25, reason: 'Faol ishtirok' },
    });
    expect(ok.statusCode).toBe(201);
    const body = ok.json();
    expect(body.replayed).toBe(false);
    expect(body.effectiveLessonAmount).toBe(25);
    expect(body.entry).toMatchObject({
      entryType: 'EARN',
      branchId: branchAId,
      groupId: groupAId,
      lessonId: l.lessonId,
      studentId: studentA1Id,
      teacherId: teacherA1Id,
      amountDelta: 25,
      parentEntryId: null,
      reason: 'Faol ishtirok',
    });
    expect(body.entry).not.toHaveProperty('requestPayloadHash');
    expect(body.entry).not.toHaveProperty('idempotencyKey');
  });

  it('4, 5, 6, 7, 8 & 28. rejects client-supplied actor/branch fields and derives teacher_id strictly from session', async () => {
    const l = await seedLessonWithAttendance({
      branchId: branchAId,
      groupId: groupAId,
      studentId: studentA1Id,
      markerUserId: teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });

    const forbiddenBodies = [
      { lessonId: l.lessonId, studentId: studentA1Id, amount: 10, teacherId: teacherBId },
      { lessonId: l.lessonId, studentId: studentA1Id, amount: 10, teacher_id: teacherBId },
      { lessonId: l.lessonId, studentId: studentA1Id, amount: 10, branchId: branchBId },
      { lessonId: l.lessonId, studentId: studentA1Id, amount: 10, branch_id: branchBId },
    ];

    for (const payload of forbiddenBodies) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/coins/earn',
        headers: {
          origin: ALLOWED_ORIGIN,
          cookie: teacherA1Cookie,
          'idempotency-key': uniqKey('spoof-field'),
        },
        payload,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('VALIDATION_ERROR');
    }

    // 8 & 28. Arbitrary spoof headers/query params never alter authenticated actor identity
    const res = await app.inject({
      method: 'POST',
      url: `/api/coins/earn?teacherId=${teacherBId}&userId=${teacherBId}`,
      headers: {
        origin: ALLOWED_ORIGIN,
        cookie: teacherA1Cookie,
        'idempotency-key': uniqKey('actor-check'),
        'x-teacher-id': teacherBId,
        'x-user-id': teacherBId,
      },
      payload: { lessonId: l.lessonId, studentId: studentA1Id, amount: 12 },
    });
    expect(res.statusCode).toBe(201);
    const entryId = res.json().entry.id as string;

    const dbRow = await pgCtx.adminPool.query<{ teacher_id: string }>(
      `SELECT teacher_id FROM coin_ledger_entries WHERE id = $1`,
      [entryId],
    );
    expect(dbRow.rows[0]?.teacher_id).toBe(teacherA1Id);
  });

  it('9–16. enforces Idempotency-Key validation, replay, 409 conflict, cross-teacher isolation, and concurrency', async () => {
    const l = await seedLessonWithAttendance({
      branchId: branchAId,
      groupId: groupAId,
      studentId: studentA1Id,
      markerUserId: teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });

    // 9. Missing Idempotency-Key -> 400
    const missingKey = await app.inject({
      method: 'POST',
      url: '/api/coins/earn',
      headers: { origin: ALLOWED_ORIGIN, cookie: teacherA1Cookie },
      payload: { lessonId: l.lessonId, studentId: studentA1Id, amount: 10 },
    });
    expect(missingKey.statusCode).toBe(400);
    expect(missingKey.json().error).toBe('INVALID_IDEMPOTENCY_KEY');

    // 10. Whitespace-only key -> 400
    const blankKey = await app.inject({
      method: 'POST',
      url: '/api/coins/earn',
      headers: { origin: ALLOWED_ORIGIN, cookie: teacherA1Cookie, 'idempotency-key': '   ' },
      payload: { lessonId: l.lessonId, studentId: studentA1Id, amount: 10 },
    });
    expect(blankKey.statusCode).toBe(400);
    expect(blankKey.json().error).toBe('INVALID_IDEMPOTENCY_KEY');

    // 11. Overlong (>128 chars) key -> 400
    const longKey = await app.inject({
      method: 'POST',
      url: '/api/coins/earn',
      headers: { origin: ALLOWED_ORIGIN, cookie: teacherA1Cookie, 'idempotency-key': 'k'.repeat(129) },
      payload: { lessonId: l.lessonId, studentId: studentA1Id, amount: 10 },
    });
    expect(longKey.statusCode).toBe(400);
    expect(longKey.json().error).toBe('INVALID_IDEMPOTENCY_KEY');

    // 12. Same key + same payload -> replay (200, replayed=true)
    const sharedKey = uniqKey('api-idem');
    const first = await app.inject({
      method: 'POST',
      url: '/api/coins/earn',
      headers: { origin: ALLOWED_ORIGIN, cookie: teacherA1Cookie, 'idempotency-key': sharedKey },
      payload: { lessonId: l.lessonId, studentId: studentA1Id, amount: 18 },
    });
    expect(first.statusCode).toBe(201);
    expect(first.json().replayed).toBe(false);

    const replay = await app.inject({
      method: 'POST',
      url: '/api/coins/earn',
      headers: { origin: ALLOWED_ORIGIN, cookie: teacherA1Cookie, 'idempotency-key': ` ${sharedKey} ` },
      payload: { amount: 18, studentId: studentA1Id.toUpperCase(), lessonId: l.lessonId.toUpperCase() },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().replayed).toBe(true);
    expect(replay.json().entry.id).toBe(first.json().entry.id);

    // 13. Same key + different payload -> 409
    const conflict = await app.inject({
      method: 'POST',
      url: '/api/coins/earn',
      headers: { origin: ALLOWED_ORIGIN, cookie: teacherA1Cookie, 'idempotency-key': sharedKey },
      payload: { lessonId: l.lessonId, studentId: studentA1Id, amount: 99 },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error).toBe('IDEMPOTENCY_CONFLICT');

    // 14. Different teacher (teacherB) can use the exact same key independently
    const lB = await seedLessonWithAttendance({
      branchId: branchBId,
      groupId: groupBId,
      studentId: studentBId,
      markerUserId: teacherBId,
      offsetMinutesAgo: nextOffsetMinutes(),
    });
    const otherTeacher = await app.inject({
      method: 'POST',
      url: '/api/coins/earn',
      headers: { origin: ALLOWED_ORIGIN, cookie: teacherBCookie, 'idempotency-key': sharedKey },
      payload: { lessonId: lB.lessonId, studentId: studentBId, amount: 30 },
    });
    expect(otherTeacher.statusCode).toBe(201);
    expect(otherTeacher.json().replayed).toBe(false);
    expect(otherTeacher.json().entry.teacherId).toBe(teacherBId);

    // 15. Concurrent identical API requests -> exactly 1 ledger row
    const lConcSame = await seedLessonWithAttendance({
      branchId: branchAId,
      groupId: groupAId,
      studentId: studentA1Id,
      markerUserId: teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });
    const concSameKey = uniqKey('api-conc-same');
    const [c1, c2] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/coins/earn',
        headers: { origin: ALLOWED_ORIGIN, cookie: teacherA1Cookie, 'idempotency-key': concSameKey },
        payload: { lessonId: lConcSame.lessonId, studentId: studentA1Id, amount: 14 },
      }),
      app.inject({
        method: 'POST',
        url: '/api/coins/earn',
        headers: { origin: ALLOWED_ORIGIN, cookie: teacherA1Cookie, 'idempotency-key': concSameKey },
        payload: { lessonId: lConcSame.lessonId, studentId: studentA1Id, amount: 14 },
      }),
    ]);
    expect([c1.statusCode, c2.statusCode].sort()).toEqual([200, 201]);
    expect(c1.json().entry.id).toBe(c2.json().entry.id);

    const sameCount = await pgCtx.adminPool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM coin_ledger_entries WHERE lesson_id = $1 AND student_id = $2`,
      [lConcSame.lessonId, studentA1Id],
    );
    expect(sameCount.rows[0]?.cnt).toBe('1');

    // 16. Concurrent different payloads with same key -> one 201 and one 409
    const lConcDiff = await seedLessonWithAttendance({
      branchId: branchAId,
      groupId: groupAId,
      studentId: studentA2Id,
      markerUserId: teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });
    const concDiffKey = uniqKey('api-conc-diff');
    const [d1, d2] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/coins/earn',
        headers: { origin: ALLOWED_ORIGIN, cookie: teacherA1Cookie, 'idempotency-key': concDiffKey },
        payload: { lessonId: lConcDiff.lessonId, studentId: studentA2Id, amount: 11 },
      }),
      app.inject({
        method: 'POST',
        url: '/api/coins/earn',
        headers: { origin: ALLOWED_ORIGIN, cookie: teacherA1Cookie, 'idempotency-key': concDiffKey },
        payload: { lessonId: lConcDiff.lessonId, studentId: studentA2Id, amount: 77 },
      }),
    ]);
    expect([d1.statusCode, d2.statusCode].sort()).toEqual([201, 409]);
  });

  it('17–22. validates UUIDs, integer/non-negative/zero amounts, unknown fields, and attendance existence', async () => {
    const lWithAtt = await seedLessonWithAttendance({
      branchId: branchAId,
      groupId: groupAId,
      studentId: studentA1Id,
      markerUserId: teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });

    // 17. Invalid UUID
    const badUuid = await app.inject({
      method: 'POST',
      url: '/api/coins/earn',
      headers: { origin: ALLOWED_ORIGIN, cookie: teacherA1Cookie, 'idempotency-key': uniqKey('bad-uuid') },
      payload: { lessonId: 'not-a-uuid', studentId: studentA1Id, amount: 5 },
    });
    expect(badUuid.statusCode).toBe(400);

    // 18. Negative EARN amount
    const negAmt = await app.inject({
      method: 'POST',
      url: '/api/coins/earn',
      headers: { origin: ALLOWED_ORIGIN, cookie: teacherA1Cookie, 'idempotency-key': uniqKey('neg-amt') },
      payload: { lessonId: lWithAtt.lessonId, studentId: studentA1Id, amount: -1 },
    });
    expect(negAmt.statusCode).toBe(400);

    // 19. Fractional amount
    const fracAmt = await app.inject({
      method: 'POST',
      url: '/api/coins/earn',
      headers: { origin: ALLOWED_ORIGIN, cookie: teacherA1Cookie, 'idempotency-key': uniqKey('frac-amt') },
      payload: { lessonId: lWithAtt.lessonId, studentId: studentA1Id, amount: 2.5 },
    });
    expect(fracAmt.statusCode).toBe(400);

    // 21. Unknown field rejected
    const extraField = await app.inject({
      method: 'POST',
      url: '/api/coins/earn',
      headers: { origin: ALLOWED_ORIGIN, cookie: teacherA1Cookie, 'idempotency-key': uniqKey('extra') },
      payload: { lessonId: lWithAtt.lessonId, studentId: studentA1Id, amount: 5, unexpected: true },
    });
    expect(extraField.statusCode).toBe(400);

    // 20. Zero amount accepted
    const zeroAmt = await app.inject({
      method: 'POST',
      url: '/api/coins/earn',
      headers: { origin: ALLOWED_ORIGIN, cookie: teacherA1Cookie, 'idempotency-key': uniqKey('zero-amt') },
      payload: { lessonId: lWithAtt.lessonId, studentId: studentA1Id, amount: 0 },
    });
    expect(zeroAmt.statusCode).toBe(201);
    expect(zeroAmt.json().entry.amountDelta).toBe(0);

    // 22. Missing attendance rejected (409)
    const lNoAtt = await seedLessonWithAttendance({
      branchId: branchAId,
      groupId: groupAId,
      offsetMinutesAgo: nextOffsetMinutes(),
    });
    const noAtt = await app.inject({
      method: 'POST',
      url: '/api/coins/earn',
      headers: { origin: ALLOWED_ORIGIN, cookie: teacherA1Cookie, 'idempotency-key': uniqKey('no-att') },
      payload: { lessonId: lNoAtt.lessonId, studentId: studentA1Id, amount: 10 },
    });
    expect(noAtt.statusCode).toBe(409);
    expect(noAtt.json().error).toBe('ATTENDANCE_REQUIRED');
  });

  it('23–27. enforces correction rules, deadline lock, and ensures no SQL/stack-trace leakage', async () => {
    const l = await seedLessonWithAttendance({
      branchId: branchAId,
      groupId: groupAId,
      studentId: studentA1Id,
      markerUserId: teacherA1Id,
      offsetMinutesAgo: nextOffsetMinutes(),
    });

    const baseEarn = await app.inject({
      method: 'POST',
      url: '/api/coins/earn',
      headers: { origin: ALLOWED_ORIGIN, cookie: teacherA1Cookie, 'idempotency-key': uniqKey('base') },
      payload: { lessonId: l.lessonId, studentId: studentA1Id, amount: 10 },
    });
    expect(baseEarn.statusCode).toBe(201);
    const earnId = baseEarn.json().entry.id as string;

    // 23. Valid correction accepted (and reduces to 0)
    const corr1 = await app.inject({
      method: 'POST',
      url: '/api/coins/corrections',
      headers: { origin: ALLOWED_ORIGIN, cookie: teacherA1Cookie, 'idempotency-key': uniqKey('corr-1') },
      payload: { lessonId: l.lessonId, studentId: studentA1Id, amountDelta: -10, reason: 'Xatolik tuzatildi' },
    });
    expect(corr1.statusCode).toBe(201);
    expect(corr1.json().entry.entryType).toBe('EARN_CORRECTION');
    expect(corr1.json().entry.parentEntryId).toBe(earnId);
    expect(corr1.json().effectiveLessonAmount).toBe(0);
    const corr1Id = corr1.json().entry.id as string;

    // 24. Correction resulting in negative balance -> 409
    const negCorr = await app.inject({
      method: 'POST',
      url: '/api/coins/corrections',
      headers: { origin: ALLOWED_ORIGIN, cookie: teacherA1Cookie, 'idempotency-key': uniqKey('corr-neg') },
      payload: { lessonId: l.lessonId, studentId: studentA1Id, amountDelta: -1 },
    });
    expect(negCorr.statusCode).toBe(409);
    expect(negCorr.json().error).toBe('NEGATIVE_EFFECTIVE_AMOUNT');

    // 26. Correction-of-correction -> 400
    const corrOfCorr = await app.inject({
      method: 'POST',
      url: '/api/coins/corrections',
      headers: { origin: ALLOWED_ORIGIN, cookie: teacherA1Cookie, 'idempotency-key': uniqKey('corr-of-corr') },
      payload: {
        lessonId: l.lessonId,
        studentId: studentA1Id,
        amountDelta: 5,
        parentEntryId: corr1Id,
      },
    });
    expect(corrOfCorr.statusCode).toBe(400);
    expect(corrOfCorr.json().error).toBe('INVALID_PARENT_ENTRY');

    // 25. Correction after deadline -> 409
    const expiredLessonId = (
      await pgCtx.adminPool.query<{ id: string }>(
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
        [groupAId],
      )
    ).rows[0]!.id;

    await pgCtx.adminPool.query(`ALTER TABLE attendance DISABLE TRIGGER attendance_enforce_rules`);
    let expiredAttId: string;
    try {
      expiredAttId = (
        await pgCtx.adminPool.query<{ id: string }>(
          `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
           VALUES ($1, $2, $3, $4, 'PRESENT', $5)
           RETURNING id`,
          [expiredLessonId, groupAId, branchAId, studentA2Id, teacherA1Id],
        )
      ).rows[0]!.id;
    } finally {
      await pgCtx.adminPool.query(`ALTER TABLE attendance ENABLE TRIGGER attendance_enforce_rules`);
    }

    await pgCtx.adminPool.query(`ALTER TABLE coin_ledger_entries DISABLE TRIGGER coin_ledger_enforce_rules`);
    try {
      await pgCtx.adminPool.query(
        `INSERT INTO coin_ledger_entries (
           entry_type, branch_id, group_id, lesson_id, student_id, attendance_id,
           teacher_id, amount_delta, idempotency_key, request_payload_hash
         ) VALUES ('EARN', $1, $2, $3, $4, $5, $6, 10, $7, $8)`,
        [
          branchAId,
          groupAId,
          expiredLessonId,
          studentA2Id,
          expiredAttId,
          teacherA1Id,
          uniqKey('api-expired-seed'),
          crypto.createHash('sha256').update('api-expired-seed').digest('hex'),
        ],
      );
    } finally {
      await pgCtx.adminPool.query(`ALTER TABLE coin_ledger_entries ENABLE TRIGGER coin_ledger_enforce_rules`);
    }

    const afterDeadline = await app.inject({
      method: 'POST',
      url: '/api/coins/corrections',
      headers: { origin: ALLOWED_ORIGIN, cookie: teacherA1Cookie, 'idempotency-key': uniqKey('after-dl') },
      payload: { lessonId: expiredLessonId, studentId: studentA2Id, amountDelta: -2 },
    });
    expect(afterDeadline.statusCode).toBe(409);
    expect(afterDeadline.json().error).toBe('LESSON_LOCKED');

    // 27. Error responses do not leak SQL, constraint names, or stack traces
    for (const errRes of [negCorr, corrOfCorr, afterDeadline]) {
      const raw = errRes.body;
      expect(raw).not.toMatch(/SELECT |INSERT |UPDATE |coin_ledger_|pg_advisory|stack|\n\s*at\s+/i);
    }
  });
});
