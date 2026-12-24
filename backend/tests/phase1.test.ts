import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createFirstSystemAdmin } from '../src/cli/create-admin.js';
import { loadEnv } from '../src/config/env.js';
import { users } from '../src/db/schema.js';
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

describe('EduCore Phase 1 — RBAC, TOP_MANAGER Parity, Teacher & Subject Branch Ownership (Real PostgreSQL 16)', () => {
  let pgCtx: PgTestContext;
  let app: FastifyInstance;

  const sysAdminEmail = 'sysadmin.p1@educore.uz';
  const sysAdminPassword = randomPassword();
  const topManagerEmail = 'top.manager.p1@educore.uz';
  const topManagerPassword = randomPassword();
  const branchAdminAEmail = 'ba.a.p1@educore.uz';
  const branchAdminAPassword = randomPassword();
  const branchAdminBEmail = 'ba.b.p1@educore.uz';
  const branchAdminBPassword = randomPassword();
  const teacherAEmail = 'teacher.a.p1@educore.uz';
  const teacherAPassword = randomPassword();
  const teacherBEmail = 'teacher.b.p1@educore.uz';
  const teacherBPassword = randomPassword();

  let branchAId = '';
  let branchBId = '';
  let branchAdminAId = '';
  let teacherAId = '';
  let teacherBId = '';
  let subjectAId = '';
  let subjectBId = '';
  let groupAId = '';
  let studentAId = '';
  let studentBId = '';

  beforeAll(async () => {
    pgCtx = await startPgTestContext();
    const env = loadEnv({
      NODE_ENV: 'test',
      DATABASE_URL: pgCtx.appDatabaseUrl,
      ADMIN_DATABASE_URL: pgCtx.adminDatabaseUrl,
      ALLOWED_ORIGINS: ALLOWED_ORIGIN,
      COOKIE_SECURE: 'false',
      LOGIN_RATE_LIMIT_IP_MAX: '200',
      LOGIN_RATE_LIMIT_EMAIL_MAX: '100',
      LOGIN_RATE_LIMIT_WINDOW_MS: '60000',
    });

    app = await buildApp({ db: pgCtx.appConn.db, env, logger: false });

    await createFirstSystemAdmin(pgCtx.appConn.db, {
      email: sysAdminEmail,
      fullName: 'Phase 1 System Admin',
      password: sysAdminPassword,
    });

    const sysCookie = await loginAs(sysAdminEmail, sysAdminPassword);

    const bA = await app.inject({
      method: 'POST',
      url: '/api/branches',
      headers: { origin: ALLOWED_ORIGIN, cookie: sysCookie },
      payload: { name: 'Chilonzor P1' },
    });
    expect(bA.statusCode).toBe(201);
    branchAId = bA.json().branch.id;

    const bB = await app.inject({
      method: 'POST',
      url: '/api/branches',
      headers: { origin: ALLOWED_ORIGIN, cookie: sysCookie },
      payload: { name: 'Yunusobod P1' },
    });
    expect(bB.statusCode).toBe(201);
    branchBId = bB.json().branch.id;

    const createUser = async (cookie: string, payload: Record<string, unknown>) => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/users',
        headers: { origin: ALLOWED_ORIGIN, cookie },
        payload,
      });
      expect(res.statusCode).toBe(201);
      return res.json().user.id as string;
    };

    await createUser(sysCookie, {
      email: topManagerEmail,
      fullName: 'Phase 1 Top Manager',
      password: topManagerPassword,
      role: 'TOP_MANAGER',
    });

    const topCookie = await loginAs(topManagerEmail, topManagerPassword);

    // TOP_MANAGER creates BRANCH_ADMIN accounts with full parity to SYSTEM_ADMIN
    branchAdminAId = await createUser(topCookie, {
      email: branchAdminAEmail,
      fullName: 'Branch Admin A',
      password: branchAdminAPassword,
      role: 'BRANCH_ADMIN',
      branchId: branchAId,
    });

    await createUser(topCookie, {
      email: branchAdminBEmail,
      fullName: 'Branch Admin B',
      password: branchAdminBPassword,
      role: 'BRANCH_ADMIN',
      branchId: branchBId,
    });

    teacherBId = await createUser(topCookie, {
      email: teacherBEmail,
      fullName: 'Teacher Branch B',
      password: teacherBPassword,
      role: 'TEACHER',
      branchId: branchBId,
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

  it('enforces exactly 4 roles in PostgreSQL enum (no MANAGER, no STUDENT)', async () => {
    const enumRes = await pgCtx.appConn.pool.query<{ enumlabel: string }>(
      `SELECT e.enumlabel
         FROM pg_enum e
         JOIN pg_type t ON t.oid = e.enumtypid
        WHERE t.typname = 'user_role'
        ORDER BY e.enumsortorder`,
    );
    expect(enumRes.rows.map((r) => r.enumlabel)).toEqual([
      'SYSTEM_ADMIN',
      'TOP_MANAGER',
      'BRANCH_ADMIN',
      'TEACHER',
    ]);

    await expect(
      pgCtx.adminPool.query(
        `INSERT INTO users (email, full_name, password_hash, role, branch_id)
         VALUES ('bad.mgr@educore.uz', 'Bad Manager', 'dummyhash', 'MANAGER', NULL)`,
      ),
    ).rejects.toMatchObject({ code: '22P02' });

    await expect(
      pgCtx.adminPool.query(
        `INSERT INTO users (email, full_name, password_hash, role, branch_id)
         VALUES ('bad.student@educore.uz', 'Bad Student', 'dummyhash', 'STUDENT', $1)`,
        [branchAId],
      ),
    ).rejects.toMatchObject({ code: '22P02' });
  });

  it('allows BRANCH_ADMIN to manage own-branch teachers only and denies privilege escalation', async () => {
    const baACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);

    // BRANCH_ADMIN creates a TEACHER in own branch (omitting branchId derives actor.branchId)
    const createTeacherRes = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {
        email: teacherAEmail,
        fullName: 'Teacher Branch A',
        password: teacherAPassword,
        role: 'TEACHER',
      },
    });
    expect(createTeacherRes.statusCode).toBe(201);
    expect(createTeacherRes.json().user.branchId).toBe(branchAId);
    teacherAId = createTeacherRes.json().user.id;

    // BRANCH_ADMIN can update own-branch TEACHER name
    const updateOwnTeacher = await app.inject({
      method: 'PATCH',
      url: `/api/users/${teacherAId}`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { fullName: 'Teacher Branch A Updated' },
    });
    expect(updateOwnTeacher.statusCode).toBe(200);
    expect(updateOwnTeacher.json().user.fullName).toBe('Teacher Branch A Updated');

    // BRANCH_ADMIN cannot create TEACHER in another branch
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/users',
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: {
            email: 'cross.teacher@educore.uz',
            fullName: 'Cross Teacher',
            password: randomPassword(),
            role: 'TEACHER',
            branchId: branchBId,
          },
        })
      ).statusCode,
    ).toBe(403);

    // BRANCH_ADMIN cannot create SYSTEM_ADMIN, TOP_MANAGER, or BRANCH_ADMIN
    for (const role of ['SYSTEM_ADMIN', 'TOP_MANAGER', 'BRANCH_ADMIN']) {
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/users',
            headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
            payload: {
              email: `esc.${role.toLowerCase()}@educore.uz`,
              fullName: 'Escalation',
              password: randomPassword(),
              role,
              branchId: role === 'BRANCH_ADMIN' ? branchAId : null,
            },
          })
        ).statusCode,
      ).toBe(403);
    }

    // BRANCH_ADMIN cannot update another branch's teacher
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/users/${teacherBId}`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { fullName: 'Tampered' },
        })
      ).statusCode,
    ).toBe(403);

    // BRANCH_ADMIN cannot escalate own-branch teacher role or move them to another branch
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/users/${teacherAId}`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { role: 'BRANCH_ADMIN' },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/users/${teacherAId}`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { branchId: branchBId },
        })
      ).statusCode,
    ).toBe(403);

    // BRANCH_ADMIN cannot edit non-TEACHER users even in own branch
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/users/${branchAdminAId}`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { fullName: 'Self Edit' },
        })
      ).statusCode,
    ).toBe(403);
  });

  it('enforces branch-specific subjects ownership and prevents cross-branch subject usage in groups', async () => {
    const baACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);
    const baBCookie = await loginAs(branchAdminBEmail, branchAdminBPassword);
    const teacherACookie = await loginAs(teacherAEmail, teacherAPassword);

    // BRANCH_ADMIN A creates subject without passing branchId (derived from session)
    const subARes = await app.inject({
      method: 'POST',
      url: '/api/subjects',
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { name: 'Fizika' },
    });
    expect(subARes.statusCode).toBe(201);
    expect(subARes.json().subject.branchId).toBe(branchAId);
    subjectAId = subARes.json().subject.id;

    // Duplicate subject name in same branch -> 409
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/subjects',
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { name: 'Fizika' },
        })
      ).statusCode,
    ).toBe(409);

    // Same subject name in Branch B -> 201
    const subBRes = await app.inject({
      method: 'POST',
      url: '/api/subjects',
      headers: { origin: ALLOWED_ORIGIN, cookie: baBCookie },
      payload: { name: 'Fizika' },
    });
    expect(subBRes.statusCode).toBe(201);
    subjectBId = subBRes.json().subject.id;

    // BRANCH_ADMIN A and TEACHER A see only Branch A subjects
    for (const cookie of [baACookie, teacherACookie]) {
      const listRes = await app.inject({
        method: 'GET',
        url: '/api/subjects',
        headers: { cookie },
      });
      expect(listRes.statusCode).toBe(200);
      const branchIds = listRes.json().items.map((s: { branchId: string }) => s.branchId);
      expect(branchIds).toEqual([branchAId]);

      // Querying another branch's subjects -> 403
      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/api/subjects?branchId=${branchBId}`,
            headers: { cookie },
          })
        ).statusCode,
      ).toBe(403);
    }

    // BRANCH_ADMIN A cannot update Branch B subject
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/subjects/${subjectBId}`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { name: 'Tampered' },
        })
      ).statusCode,
    ).toBe(403);

    // Group in Branch A referencing Branch B subject -> 403 via API and 23503 via direct SQL
    const crossSubGroup = await app.inject({
      method: 'POST',
      url: '/api/groups',
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {
        branchId: branchAId,
        subjectId: subjectBId,
        name: 'Cross Subject Group',
        scheduleDays: 'ODD',
        startTime: '09:00',
        endTime: '10:30',
      },
    });
    expect(crossSubGroup.statusCode).toBe(403);
    expect(crossSubGroup.json().error).toBe('CROSS_BRANCH_SUBJECT');

    await expect(
      pgCtx.appConn.pool.query(
        `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
         VALUES ($1, $2, 'SQL Cross Subject', 'ODD', '09:00', '10:30')`,
        [branchAId, subjectBId],
      ),
    ).rejects.toMatchObject({ code: '23503' });

    // subjects.branch_id is immutable and DELETE is blocked
    await expect(
      pgCtx.appConn.pool.query(`UPDATE subjects SET branch_id = $1 WHERE id = $2`, [
        branchBId,
        subjectAId,
      ]),
    ).rejects.toMatchObject({ code: '55000' });

    await expect(
      pgCtx.adminPool.query(`DELETE FROM subjects WHERE id = $1`, [subjectAId]),
    ).rejects.toMatchObject({ code: '55000' });
  });

  it('prevents cross-branch teacher & student assignments (API + SQL) and guards teacher branch transfers', async () => {
    const baACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);
    const baBCookie = await loginAs(branchAdminBEmail, branchAdminBPassword);
    const topCookie = await loginAs(topManagerEmail, topManagerPassword);

    // Create Group A in Branch A
    const gRes = await app.inject({
      method: 'POST',
      url: '/api/groups',
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {
        subjectId: subjectAId,
        name: 'Fizika A-1',
        scheduleDays: 'ODD',
        startTime: '09:00',
        endTime: '10:30',
      },
    });
    expect(gRes.statusCode).toBe(201);
    groupAId = gRes.json().group.id;

    const todayStartIso = `${tashkentDateOffset(0)}T00:00:00+05:00`;

    // Assigning Branch B teacher to Branch A group -> 403 via API
    const crossTeacherApi = await app.inject({
      method: 'POST',
      url: `/api/groups/${groupAId}/teacher-assignments`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { teacherId: teacherBId, effectiveFrom: todayStartIso },
    });
    expect(crossTeacherApi.statusCode).toBe(403);
    expect(crossTeacherApi.json().error).toBe('CROSS_BRANCH_TEACHER_ASSIGNMENT');

    // Assigning Branch B teacher to Branch A group -> 23514 via direct SQL as educore_app
    await expect(
      pgCtx.appConn.pool.query(
        `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
         VALUES ($1, $2, $3)`,
        [groupAId, teacherBId, todayStartIso],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    // Valid same-branch teacher assignment succeeds
    const validAssign = await app.inject({
      method: 'POST',
      url: `/api/groups/${groupAId}/teacher-assignments`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { teacherId: teacherAId, effectiveFrom: todayStartIso },
    });
    expect(validAssign.statusCode).toBe(201);

    // TOP_MANAGER cannot move Teacher A to Branch B while active assignment exists in Branch A
    const moveTeacherRes = await app.inject({
      method: 'PATCH',
      url: `/api/users/${teacherAId}`,
      headers: { origin: ALLOWED_ORIGIN, cookie: topCookie },
      payload: { branchId: branchBId },
    });
    expect(moveTeacherRes.statusCode).toBe(400);
    expect(moveTeacherRes.json().error).toBe('ROLE_BRANCH_CONSTRAINT_VIOLATION');

    // Create Student A (Branch A) and Student B (Branch B)
    const sARes = await app.inject({
      method: 'POST',
      url: '/api/students',
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { fullName: 'Oquvchi Branch A' },
    });
    expect(sARes.statusCode).toBe(201);
    expect(sARes.json().student.branchId).toBe(branchAId);
    studentAId = sARes.json().student.id;

    const sBRes = await app.inject({
      method: 'POST',
      url: '/api/students',
      headers: { origin: ALLOWED_ORIGIN, cookie: baBCookie },
      payload: { fullName: 'Oquvchi Branch B' },
    });
    expect(sBRes.statusCode).toBe(201);
    studentBId = sBRes.json().student.id;

    // Cross-branch student enrollment -> 403 via API
    const crossStudentApi = await app.inject({
      method: 'POST',
      url: `/api/groups/${groupAId}/memberships`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { studentId: studentBId, effectiveFrom: todayStartIso },
    });
    expect(crossStudentApi.statusCode).toBe(403);
    expect(crossStudentApi.json().error).toBe('CROSS_BRANCH_STUDENT_ENROLLMENT');

    // Valid same-branch enrollment succeeds
    const validEnroll = await app.inject({
      method: 'POST',
      url: `/api/groups/${groupAId}/memberships`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { studentId: studentAId, effectiveFrom: todayStartIso },
    });
    expect(validEnroll.statusCode).toBe(201);
  });

  it('respects temporal effective_from / effective_to bounds for TEACHER access', async () => {
    const baACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);
    const teacherACookie = await loginAs(teacherAEmail, teacherAPassword);

    // Create a second group in Branch A with a FUTURE teacher assignment (starts in +5 days)
    const futureGroupRes = await app.inject({
      method: 'POST',
      url: '/api/groups',
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {
        subjectId: subjectAId,
        name: 'Fizika Future',
        scheduleDays: 'EVEN',
        startTime: '14:00',
        endTime: '15:30',
      },
    });
    expect(futureGroupRes.statusCode).toBe(201);
    const futureGroupId = futureGroupRes.json().group.id as string;

    const futureFromIso = `${tashkentDateOffset(5)}T00:00:00+05:00`;
    const assignFuture = await app.inject({
      method: 'POST',
      url: `/api/groups/${futureGroupId}/teacher-assignments`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { teacherId: teacherAId, effectiveFrom: futureFromIso },
    });
    expect(assignFuture.statusCode).toBe(201);

    // Teacher A must NOT see futureGroupId today (effective_from is in the future)
    const groupsRes = await app.inject({
      method: 'GET',
      url: '/api/groups',
      headers: { cookie: teacherACookie },
    });
    expect(groupsRes.statusCode).toBe(200);
    const visibleGroupIds = groupsRes.json().items.map((g: { id: string }) => g.id);
    expect(visibleGroupIds).toContain(groupAId);
    expect(visibleGroupIds).not.toContain(futureGroupId);

    // Teacher A must NOT access lessons of futureGroupId today
    const futureLessonsRes = await app.inject({
      method: 'GET',
      url: `/api/groups/${futureGroupId}/lessons`,
      headers: { cookie: teacherACookie },
    });
    expect(futureLessonsRes.statusCode).toBe(403);
  });

  it('H1: serializes concurrent teacher branch transfer and group assignment in PostgreSQL', async () => {
    const baACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);
    const todayStartIso = `${tashkentDateOffset(0)}T00:00:00+05:00`;

    // Run 5 iterations with fresh teacher + fresh group in Branch A to exercise both race orderings
    for (let i = 0; i < 5; i += 1) {
      const tRes = await app.inject({
        method: 'POST',
        url: '/api/users',
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: {
          email: `race.teacher.${i}@educore.uz`,
          fullName: `Race Teacher ${i}`,
          password: randomPassword(),
          role: 'TEACHER',
        },
      });
      expect(tRes.statusCode).toBe(201);
      const raceTeacherId = tRes.json().user.id as string;

      const gRes = await app.inject({
        method: 'POST',
        url: '/api/groups',
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: {
          subjectId: subjectAId,
          name: `Race Group H1-${i}`,
          scheduleDays: 'ODD',
          startTime: '16:00',
          endTime: '17:00',
        },
      });
      expect(gRes.statusCode).toBe(201);
      const raceGroupId = gRes.json().group.id as string;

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

      const [moveResult, assignResult] = await Promise.all([
        runTx(`UPDATE users SET branch_id = $1 WHERE id = $2`, [branchBId, raceTeacherId]),
        runTx(
          `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
           VALUES ($1, $2, $3)`,
          [raceGroupId, raceTeacherId, todayStartIso],
        ),
      ]);

      // Exactly one must succeed, the other must fail with 23514 (never both succeeding, never 40P01 deadlock)
      expect([moveResult.ok, assignResult.ok].filter(Boolean).length).toBe(1);
      const failed = moveResult.ok ? assignResult : moveResult;
      expect(failed.ok).toBe(false);
      if (!failed.ok) {
        expect(failed.code).toBe('23514');
      }

      // Verify zero cross-branch state exists in PostgreSQL
      const violationCheck = await pgCtx.appConn.pool.query(
        `SELECT 1
           FROM group_teacher_assignments gta
           JOIN groups g ON g.id = gta.group_id
           JOIN users u ON u.id = gta.teacher_id
          WHERE gta.teacher_id = $1
            AND (gta.effective_to IS NULL OR gta.effective_to > now())
            AND u.branch_id IS DISTINCT FROM g.branch_id`,
        [raceTeacherId],
      );
      expect(violationCheck.rowCount).toBe(0);
    }
  });

  it('H2: serializes concurrent teacher assignments to the same group without 40P01 deadlocks', async () => {
    const baACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);
    const todayStartIso = `${tashkentDateOffset(0)}T00:00:00+05:00`;

    const t1Res = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {
        email: 'h2.teacher1@educore.uz',
        fullName: 'H2 Teacher One',
        password: randomPassword(),
        role: 'TEACHER',
      },
    });
    expect(t1Res.statusCode).toBe(201);
    const t1Id = t1Res.json().user.id as string;

    const t2Res = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {
        email: 'h2.teacher2@educore.uz',
        fullName: 'H2 Teacher Two',
        password: randomPassword(),
        role: 'TEACHER',
      },
    });
    expect(t2Res.statusCode).toBe(201);
    const t2Id = t2Res.json().user.id as string;

    for (let i = 0; i < 5; i += 1) {
      const gRes = await app.inject({
        method: 'POST',
        url: '/api/groups',
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: {
          subjectId: subjectAId,
          name: `Race Group H2-${i}`,
          scheduleDays: 'EVEN',
          startTime: '17:00',
          endTime: '18:00',
        },
      });
      expect(gRes.statusCode).toBe(201);
      const raceGroupId = gRes.json().group.id as string;

      const runInsert = async (teacherId: string) => {
        const client = new pg.Client({ connectionString: pgCtx.appDatabaseUrl });
        await client.connect();
        try {
          await client.query('BEGIN');
          await client.query(
            `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
             VALUES ($1, $2, $3)`,
            [raceGroupId, teacherId, todayStartIso],
          );
          await client.query('COMMIT');
          return { ok: true as const };
        } catch (err) {
          await client.query('ROLLBACK');
          return { ok: false as const, code: (err as { code?: string }).code };
        } finally {
          await client.end();
        }
      };

      const results = await Promise.all([runInsert(t1Id), runInsert(t2Id)]);
      expect(results.filter((r) => r.ok).length).toBe(1);
      expect(results.filter((r) => !r.ok && r.code === '23P01').length).toBe(1);
    }
  });

  it('M1: eliminates BRANCH_ADMIN update TOCTOU when a teacher is concurrently promoted or moved', async () => {
    const baACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);
    const topCookie = await loginAs(topManagerEmail, topManagerPassword);

    const tRes = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {
        email: 'm1.toctou.teacher@educore.uz',
        fullName: 'TOCTOU Teacher',
        password: randomPassword(),
        role: 'TEACHER',
      },
    });
    expect(tRes.statusCode).toBe(201);
    const targetId = tRes.json().user.id as string;

    // Hold a FOR UPDATE lock while promoting the teacher to BRANCH_ADMIN, and send BRANCH_ADMIN PATCH concurrently
    const client = new pg.Client({ connectionString: pgCtx.appDatabaseUrl });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [targetId]);
      await client.query(`UPDATE users SET role = 'BRANCH_ADMIN' WHERE id = $1`, [targetId]);

      const baPatchPromise = app.inject({
        method: 'PATCH',
        url: `/api/users/${targetId}`,
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: { fullName: 'Stale Branch Admin Edit' },
      });

      // Small delay so BRANCH_ADMIN tx blocks on FOR UPDATE, then commit promotion
      await new Promise((r) => setTimeout(r, 80));
      await client.query('COMMIT');

      const baPatchRes = await baPatchPromise;
      expect(baPatchRes.statusCode).toBe(403);
      expect(baPatchRes.json().error).toBe('FORBIDDEN');

      // Verify name was NOT overwritten
      const checkRow = await pgCtx.appConn.pool.query<{ full_name: string; role: string }>(
        `SELECT full_name, role FROM users WHERE id = $1`,
        [targetId],
      );
      expect(checkRow.rows[0]?.role).toBe('BRANCH_ADMIN');
      expect(checkRow.rows[0]?.full_name).toBe('TOCTOU Teacher');
    } finally {
      await client.end();
    }

    // Also test concurrent move to Branch B via TOP_MANAGER
    const t2Res = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {
        email: 'm1.move.teacher@educore.uz',
        fullName: 'Move Teacher',
        password: randomPassword(),
        role: 'TEACHER',
      },
    });
    expect(t2Res.statusCode).toBe(201);
    const target2Id = t2Res.json().user.id as string;

    const [topMove, baEdit] = await Promise.all([
      app.inject({
        method: 'PATCH',
        url: `/api/users/${target2Id}`,
        headers: { origin: ALLOWED_ORIGIN, cookie: topCookie },
        payload: { branchId: branchBId },
      }),
      app.inject({
        method: 'PATCH',
        url: `/api/users/${target2Id}`,
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: { fullName: 'Edited By A' },
      }),
    ]);

    expect(topMove.statusCode).toBe(200);
    // Either BA ran first (200) before move or ran after move and was rejected (403)
    expect([200, 403]).toContain(baEdit.statusCode);
  });

  it('M2: protects the last active SYSTEM_ADMIN against deactivation, demotion, and concurrent races', async () => {
    const sysCookie = await loginAs(sysAdminEmail, sysAdminPassword);
    const topCookie = await loginAs(topManagerEmail, topManagerPassword);

    const sysRow = await pgCtx.appConn.pool.query<{ id: string }>(
      `SELECT id FROM users WHERE email = $1`,
      [sysAdminEmail],
    );
    const sysAdmin1Id = sysRow.rows[0]!.id;

    // 1. Last active SYSTEM_ADMIN cannot self-deactivate
    const selfDeactivate = await app.inject({
      method: 'PATCH',
      url: `/api/users/${sysAdmin1Id}`,
      headers: { origin: ALLOWED_ORIGIN, cookie: sysCookie },
      payload: { isActive: false },
    });
    expect(selfDeactivate.statusCode).toBe(409);
    expect(selfDeactivate.json().error).toBe('LAST_SYSTEM_ADMIN_PROTECTED');

    // 2. Last active SYSTEM_ADMIN cannot be demoted (even by TOP_MANAGER)
    const demoteLast = await app.inject({
      method: 'PATCH',
      url: `/api/users/${sysAdmin1Id}`,
      headers: { origin: ALLOWED_ORIGIN, cookie: topCookie },
      payload: { role: 'TOP_MANAGER' },
    });
    expect(demoteLast.statusCode).toBe(409);
    expect(demoteLast.json().error).toBe('LAST_SYSTEM_ADMIN_PROTECTED');

    // 3. Create a second SYSTEM_ADMIN -> deactivating one succeeds, then the remaining one is protected
    const sys2Email = 'sysadmin2.m2@educore.uz';
    const sys2Password = randomPassword();
    const createSys2 = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { origin: ALLOWED_ORIGIN, cookie: topCookie },
      payload: {
        email: sys2Email,
        fullName: 'Second System Admin',
        password: sys2Password,
        role: 'SYSTEM_ADMIN',
      },
    });
    expect(createSys2.statusCode).toBe(201);
    const sysAdmin2Id = createSys2.json().user.id as string;

    const deactivateSys2 = await app.inject({
      method: 'PATCH',
      url: `/api/users/${sysAdmin2Id}`,
      headers: { origin: ALLOWED_ORIGIN, cookie: sysCookie },
      payload: { isActive: false },
    });
    expect(deactivateSys2.statusCode).toBe(200);

    // Reactivate sysAdmin2 and race concurrent deactivation of BOTH sysAdmin1 and sysAdmin2
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/users/${sysAdmin2Id}`,
          headers: { origin: ALLOWED_ORIGIN, cookie: topCookie },
          payload: { isActive: true },
        })
      ).statusCode,
    ).toBe(200);

    const [deact1, deact2] = await Promise.all([
      app.inject({
        method: 'PATCH',
        url: `/api/users/${sysAdmin1Id}`,
        headers: { origin: ALLOWED_ORIGIN, cookie: topCookie },
        payload: { isActive: false },
      }),
      app.inject({
        method: 'PATCH',
        url: `/api/users/${sysAdmin2Id}`,
        headers: { origin: ALLOWED_ORIGIN, cookie: topCookie },
        payload: { isActive: false },
      }),
    ]);

    const statuses = [deact1.statusCode, deact2.statusCode].sort();
    expect(statuses).toEqual([200, 409]);

    const remainingActive = await pgCtx.appConn.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM users WHERE role = 'SYSTEM_ADMIN' AND is_active = true`,
    );
    expect(Number(remainingActive.rows[0]?.count ?? 0)).toBe(1);

    // Restore sysAdmin1 active for subsequent tests
    await app.inject({
      method: 'PATCH',
      url: `/api/users/${sysAdmin1Id}`,
      headers: { origin: ALLOWED_ORIGIN, cookie: topCookie },
      payload: { isActive: true },
    });
  });

  it('keeps TEACHER visibility active when effective_to is scheduled in the future', async () => {
    const baACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);
    const teacherACookie = await loginAs(teacherAEmail, teacherAPassword);
    const todayStartIso = `${tashkentDateOffset(0)}T00:00:00+05:00`;
    const futureCloseIso = `${tashkentDateOffset(10)}T23:59:00+05:00`;

    // Create a group, assign Teacher A today, then schedule closing effective_to in +10 days
    const gRes = await app.inject({
      method: 'POST',
      url: '/api/groups',
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {
        subjectId: subjectAId,
        name: 'Fizika Closing Future',
        scheduleDays: 'ODD',
        startTime: '18:00',
        endTime: '19:00',
      },
    });
    expect(gRes.statusCode).toBe(201);
    const closingGroupId = gRes.json().group.id as string;

    const assignRes = await app.inject({
      method: 'POST',
      url: `/api/groups/${closingGroupId}/teacher-assignments`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { teacherId: teacherAId, effectiveFrom: todayStartIso },
    });
    expect(assignRes.statusCode).toBe(201);
    const assignmentId = assignRes.json().assignment.id as string;

    const closeAssignRes = await app.inject({
      method: 'PATCH',
      url: `/api/groups/${closingGroupId}/teacher-assignments/${assignmentId}/close`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { effectiveTo: futureCloseIso },
    });
    expect(closeAssignRes.statusCode).toBe(200);

    // Enroll a student with a future effective_to as well
    const sRes = await app.inject({
      method: 'POST',
      url: '/api/students',
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { fullName: 'Future Closing Student' },
    });
    expect(sRes.statusCode).toBe(201);
    const closingStudentId = sRes.json().student.id as string;

    const memRes = await app.inject({
      method: 'POST',
      url: `/api/groups/${closingGroupId}/memberships`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { studentId: closingStudentId, effectiveFrom: todayStartIso },
    });
    expect(memRes.statusCode).toBe(201);
    const membershipId = memRes.json().membership.id as string;

    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/groups/${closingGroupId}/memberships/${membershipId}/close`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { effectiveTo: futureCloseIso },
        })
      ).statusCode,
    ).toBe(200);

    // Teacher A must STILL see the group, student, and lessons today
    const groupsRes = await app.inject({
      method: 'GET',
      url: '/api/groups',
      headers: { cookie: teacherACookie },
    });
    expect(groupsRes.statusCode).toBe(200);
    expect(groupsRes.json().items.map((g: { id: string }) => g.id)).toContain(closingGroupId);

    const studentsRes = await app.inject({
      method: 'GET',
      url: '/api/students',
      headers: { cookie: teacherACookie },
    });
    expect(studentsRes.statusCode).toBe(200);
    expect(studentsRes.json().items.map((s: { id: string }) => s.id)).toContain(closingStudentId);

    const lessonsRes = await app.inject({
      method: 'GET',
      url: `/api/groups/${closingGroupId}/lessons`,
      headers: { cookie: teacherACookie },
    });
    expect(lessonsRes.statusCode).toBe(200);
  });

  it('verifies TOP_MANAGER PATCH user deactivation (with session revocation) and global audit-log parity', async () => {
    const topCookie = await loginAs(topManagerEmail, topManagerPassword);
    const baACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);

    const tempEmail = 'temp.parity.teacher@educore.uz';
    const tempPassword = randomPassword();
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {
        email: tempEmail,
        fullName: 'Temp Parity Teacher',
        password: tempPassword,
        role: 'TEACHER',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const tempUserId = createRes.json().user.id as string;

    const tempCookie = await loginAs(tempEmail, tempPassword);

    // TOP_MANAGER deactivates user and revokes their active session immediately
    const deactRes = await app.inject({
      method: 'PATCH',
      url: `/api/users/${tempUserId}`,
      headers: { origin: ALLOWED_ORIGIN, cookie: topCookie },
      payload: { isActive: false },
    });
    expect(deactRes.statusCode).toBe(200);

    const meAfter = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: tempCookie },
    });
    expect(meAfter.statusCode).toBe(401);

    // TOP_MANAGER reads global audit logs across both Branch A and Branch B
    const auditRes = await app.inject({
      method: 'GET',
      url: '/api/audit-logs?limit=200',
      headers: { cookie: topCookie },
    });
    expect(auditRes.statusCode).toBe(200);
    const branchIdsInAudit = new Set(
      auditRes.json().items.map((row: { actorBranchId: string | null }) => row.actorBranchId),
    );
    expect(branchIdsInAudit.has(branchAId)).toBe(true);
    expect(branchIdsInAudit.has(branchBId)).toBe(true);
  });

  it('ensures student registration creates no user account and students cannot authenticate', async () => {
    const baACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);

    const usersBefore = Number(
      (await pgCtx.appConn.pool.query<{ count: string }>('SELECT count(*)::text AS count FROM users'))
        .rows[0]?.count ?? 0,
    );

    const sRes = await app.inject({
      method: 'POST',
      url: '/api/students',
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { fullName: 'Non Auth Student', phone: '+998901234567' },
    });
    expect(sRes.statusCode).toBe(201);
    expect(sRes.json().student).not.toHaveProperty('passwordHash');
    expect(sRes.json().student).not.toHaveProperty('role');

    const usersAfter = Number(
      (await pgCtx.appConn.pool.query<{ count: string }>('SELECT count(*)::text AS count FROM users'))
        .rows[0]?.count ?? 0,
    );
    expect(usersAfter).toBe(usersBefore);

    const loginAttempt = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: ALLOWED_ORIGIN },
      payload: { email: 'non.auth.student@educore.uz', password: randomPassword() },
    });
    expect(loginAttempt.statusCode).toBe(401);
  });

  it('M-NEW-1: avoids 40P01 deadlock when racing PATCH /api/users/:id against POST /api/groups/:id/teacher-assignments', async () => {
    const baACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);
    const topCookie = await loginAs(topManagerEmail, topManagerPassword);
    const todayStartIso = `${tashkentDateOffset(0)}T00:00:00+05:00`;

    // 1. Verify exact Drizzle SQL lock mode is FOR NO KEY UPDATE (compatible with FK FOR KEY SHARE)
    const lockSql = pgCtx.appConn.db
      .select()
      .from(users)
      .where(eq(users.id, teacherAId))
      .for('no key update')
      .limit(1)
      .toSQL().sql;
    expect(lockSql.toLowerCase()).toContain('for no key update');

    // 2. Deterministic interleaving: holding FOR NO KEY UPDATE on users does NOT block FK FOR KEY SHARE
    //    from POST /api/groups/:id/teacher-assignments, preventing the 40P01 lock-inversion cycle.
    const tDetRes = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {
        email: 'mnew1.det.teacher@educore.uz',
        fullName: 'Deterministic Lock Teacher',
        password: randomPassword(),
        role: 'TEACHER',
      },
    });
    expect(tDetRes.statusCode).toBe(201);
    const detTeacherId = tDetRes.json().user.id as string;

    const gDetRes = await app.inject({
      method: 'POST',
      url: '/api/groups',
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {
        subjectId: subjectAId,
        name: 'M-NEW-1 Det Group',
        scheduleDays: 'ODD',
        startTime: '19:00',
        endTime: '20:00',
      },
    });
    expect(gDetRes.statusCode).toBe(201);
    const detGroupId = gDetRes.json().group.id as string;

    const holder = new pg.Client({ connectionString: pgCtx.appDatabaseUrl });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      // Same lock mode as PATCH /api/users/:id before its UPDATE trigger acquires advisory lock 1001
      await holder.query(`SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE`, [detTeacherId]);

      // Must complete immediately without blocking on FOR KEY SHARE or deadlocking
      const assignWhileLocked = await app.inject({
        method: 'POST',
        url: `/api/groups/${detGroupId}/teacher-assignments`,
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: { teacherId: detTeacherId, effectiveFrom: todayStartIso },
      });
      expect(assignWhileLocked.statusCode).toBe(201);

      // Now attempting to move detTeacherId to Branch B in holder sees the committed assignment and fails cleanly with 23514 (never 40P01)
      await expect(
        holder.query(`UPDATE users SET branch_id = $1 WHERE id = $2`, [branchBId, detTeacherId]),
      ).rejects.toMatchObject({ code: '23514' });
      await holder.query('ROLLBACK');
    } finally {
      await holder.end();
    }

    // 3. API-level concurrent race: PATCH /api/users/:id (move to Branch B) vs POST /api/groups/:id/teacher-assignments (assign in Branch A)
    for (let i = 0; i < 5; i += 1) {
      const tRes = await app.inject({
        method: 'POST',
        url: '/api/users',
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: {
          email: `mnew1.race.teacher.${i}@educore.uz`,
          fullName: `M-NEW-1 Race Teacher ${i}`,
          password: randomPassword(),
          role: 'TEACHER',
        },
      });
      expect(tRes.statusCode).toBe(201);
      const raceTeacherId = tRes.json().user.id as string;

      const gRes = await app.inject({
        method: 'POST',
        url: '/api/groups',
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: {
          subjectId: subjectAId,
          name: `M-NEW-1 Race Group ${i}`,
          scheduleDays: 'EVEN',
          startTime: '19:00',
          endTime: '20:00',
        },
      });
      expect(gRes.statusCode).toBe(201);
      const raceGroupId = gRes.json().group.id as string;

      const [moveRes, assignRes] = await Promise.all([
        app.inject({
          method: 'PATCH',
          url: `/api/users/${raceTeacherId}`,
          headers: { origin: ALLOWED_ORIGIN, cookie: topCookie },
          payload: { branchId: branchBId },
        }),
        app.inject({
          method: 'POST',
          url: `/api/groups/${raceGroupId}/teacher-assignments`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { teacherId: raceTeacherId, effectiveFrom: todayStartIso },
        }),
      ]);

      // Never HTTP 500 (no 40P01 deadlock)
      expect(moveRes.statusCode).not.toBe(500);
      expect(assignRes.statusCode).not.toBe(500);

      // Exactly one succeeds, the other fails cleanly with 400 or 403
      const moveOk = moveRes.statusCode === 200;
      const assignOk = assignRes.statusCode === 201;
      expect(moveOk !== assignOk).toBe(true);

      if (moveOk) {
        expect([400, 403]).toContain(assignRes.statusCode);
      } else {
        expect(moveRes.statusCode).toBe(400);
        expect(moveRes.json().error).toBe('ROLE_BRANCH_CONSTRAINT_VIOLATION');
      }

      // Final DB state must have zero cross-branch active assignments
      const violationCheck = await pgCtx.appConn.pool.query(
        `SELECT 1
           FROM group_teacher_assignments gta
           JOIN groups g ON g.id = gta.group_id
           JOIN users u ON u.id = gta.teacher_id
          WHERE gta.teacher_id = $1
            AND (gta.effective_to IS NULL OR gta.effective_to > now())
            AND u.branch_id IS DISTINCT FROM g.branch_id`,
        [raceTeacherId],
      );
      expect(violationCheck.rowCount).toBe(0);
    }
  });

  it('H1 deterministic: enforces lock serialization across branch-change-wins, assignment-wins, rollback, and closePrevious races', async () => {
    const baACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);
    const topCookie = await loginAs(topManagerEmail, topManagerPassword);
    const todayStartIso = `${tashkentDateOffset(0)}T00:00:00+05:00`;

    const waitForAdvisoryLockWait = async (
      blockedPid: number,
      classid: number,
      timeoutMs = 3000,
    ): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const res = await pgCtx.adminPool.query<{ waiting: boolean }>(
          `SELECT EXISTS (
             SELECT 1
               FROM pg_locks
              WHERE pid = $1
                AND locktype = 'advisory'
                AND classid = $2
                AND NOT granted
           ) AS waiting`,
          [blockedPid, classid],
        );
        if (res.rows[0]?.waiting) {
          return;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(
        `Timed out waiting for pid ${blockedPid} to block on advisory lock classid=${classid}`,
      );
    };

    const createTeacherInA = async (suffix: string): Promise<string> => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/users',
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: {
          email: `h1.det.${suffix}@educore.uz`,
          fullName: `H1 Det Teacher ${suffix}`,
          password: randomPassword(),
          role: 'TEACHER',
        },
      });
      expect(res.statusCode).toBe(201);
      return res.json().user.id as string;
    };

    const createGroupInA = async (
      name: string,
      scheduleDays: 'ODD' | 'EVEN' = 'ODD',
      startTime = '08:00',
      endTime = '09:00',
    ): Promise<string> => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/groups',
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: {
          subjectId: subjectAId,
          name,
          scheduleDays,
          startTime,
          endTime,
        },
      });
      expect(res.statusCode).toBe(201);
      return res.json().group.id as string;
    };

    const openClient = async (): Promise<{ client: pg.Client; pid: number }> => {
      const client = new pg.Client({ connectionString: pgCtx.appDatabaseUrl });
      await client.connect();
      const pidRes = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      return { client, pid: pidRes.rows[0]!.pid };
    };

    // --- H1-A: Teacher branch change wins (T1 holds 1001, T2 blocks on 1001, T1 commits -> T2 fails with 23514) ---
    {
      const tId = await createTeacherInA('a');
      const gId = await createGroupInA('H1-A Group');
      const { client: t1 } = await openClient();
      const { client: t2, pid: t2Pid } = await openClient();
      try {
        await t1.query('BEGIN');
        await t1.query(`UPDATE users SET branch_id = $1 WHERE id = $2`, [branchBId, tId]);

        await t2.query('BEGIN');
        const t2InsertPromise = t2.query(
          `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
           VALUES ($1, $2, $3)`,
          [gId, tId, todayStartIso],
        );

        await waitForAdvisoryLockWait(t2Pid, 1001);
        await t1.query('COMMIT');

        await expect(t2InsertPromise).rejects.toMatchObject({
          code: '23514',
          message: expect.stringMatching(/CROSS_BRANCH_TEACHER_ASSIGNMENT/i),
        });
        await t2.query('ROLLBACK');

        const state = await pgCtx.adminPool.query<{ branch_id: string; cnt: string }>(
          `SELECT u.branch_id,
                  (SELECT count(*)::text FROM group_teacher_assignments WHERE teacher_id = u.id) AS cnt
             FROM users u
            WHERE u.id = $1`,
          [tId],
        );
        expect(state.rows[0]).toEqual({ branch_id: branchBId, cnt: '0' });
      } finally {
        await t1.end();
        await t2.end();
      }
    }

    // --- H1-B: Assignment wins (T1 holds 1003+1001+FOR KEY SHARE, T2 acquires FOR NO KEY UPDATE then blocks on 1001, T1 commits -> T2 fails with 23514) ---
    {
      const tId = await createTeacherInA('b');
      const gId = await createGroupInA('H1-B Group');
      const { client: t1 } = await openClient();
      const { client: t2, pid: t2Pid } = await openClient();
      try {
        await t1.query('BEGIN');
        await t1.query(
          `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
           VALUES ($1, $2, $3)`,
          [gId, tId, todayStartIso],
        );

        await t2.query('BEGIN');
        // FOR NO KEY UPDATE must not block on T1's FK FOR KEY SHARE
        await t2.query(`SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE`, [tId]);
        const t2UpdatePromise = t2.query(`UPDATE users SET branch_id = $1 WHERE id = $2`, [
          branchBId,
          tId,
        ]);

        await waitForAdvisoryLockWait(t2Pid, 1001);
        await t1.query('COMMIT');

        await expect(t2UpdatePromise).rejects.toMatchObject({
          code: '23514',
          message: expect.stringMatching(/Cannot change teacher branch or role/i),
        });
        await t2.query('ROLLBACK');

        const state = await pgCtx.adminPool.query<{ branch_id: string; cnt: string }>(
          `SELECT u.branch_id,
                  (SELECT count(*)::text FROM group_teacher_assignments WHERE teacher_id = u.id) AS cnt
             FROM users u
            WHERE u.id = $1`,
          [tId],
        );
        expect(state.rows[0]).toEqual({ branch_id: branchAId, cnt: '1' });
      } finally {
        await t1.end();
        await t2.end();
      }
    }

    // --- H1-D: Rollback releases locks cleanly (T1 rolls back -> blocked T2 unblocks and succeeds) ---
    {
      const tId = await createTeacherInA('d');
      const gId = await createGroupInA('H1-D Group');
      const { client: t1 } = await openClient();
      const { client: t2, pid: t2Pid } = await openClient();
      try {
        await t1.query('BEGIN');
        await t1.query(`UPDATE users SET branch_id = $1 WHERE id = $2`, [branchBId, tId]);

        await t2.query('BEGIN');
        const t2InsertPromise = t2.query(
          `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
           VALUES ($1, $2, $3) RETURNING id`,
          [gId, tId, todayStartIso],
        );

        await waitForAdvisoryLockWait(t2Pid, 1001);
        await t1.query('ROLLBACK');

        const inserted = await t2InsertPromise;
        expect(inserted.rowCount).toBe(1);
        await t2.query('COMMIT');

        const state = await pgCtx.adminPool.query<{ branch_id: string; cnt: string }>(
          `SELECT u.branch_id,
                  (SELECT count(*)::text FROM group_teacher_assignments WHERE teacher_id = u.id) AS cnt
             FROM users u
            WHERE u.id = $1`,
          [tId],
        );
        expect(state.rows[0]).toEqual({ branch_id: branchAId, cnt: '1' });
      } finally {
        await t1.end();
        await t2.end();
      }
    }

    // --- H1-C3.1: Direct pg_locks proof + deterministic closePrevious vs same-group/same-teacher INSERT (no 40P01) ---
    {
      const tOldId = await createTeacherInA('c3-old');
      const tNewId = await createTeacherInA('c3-new');
      const gId = await createGroupInA('H1-C3 Same Group');

      const initRes = await app.inject({
        method: 'POST',
        url: `/api/groups/${gId}/teacher-assignments`,
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: { teacherId: tOldId, effectiveFrom: todayStartIso },
      });
      expect(initRes.statusCode).toBe(201);

      const { client: t1, pid: t1Pid } = await openClient();
      const { client: t2, pid: t2Pid } = await openClient();
      try {
        const closeAtIso = new Date(Date.now() + 60_000).toISOString();
        const clashAtIso = new Date(Date.now() + 120_000).toISOString();

        await t1.query('BEGIN');
        await t1.query(
          `UPDATE group_teacher_assignments
              SET effective_to = $1
            WHERE group_id = $2 AND effective_to IS NULL`,
          [closeAtIso, gId],
        );

        // Verify migration 0008 lock order: UPDATE holds 1003(group_id) and does NOT hold 1001(old_teacher_id)
        const heldLocks = await pgCtx.adminPool.query<{ classid: number }>(
          `SELECT DISTINCT classid
             FROM pg_locks
            WHERE pid = $1
              AND locktype = 'advisory'
              AND granted = true`,
          [t1Pid],
        );
        const heldClassIds = heldLocks.rows.map((r) => r.classid);
        expect(heldClassIds).toContain(1003);
        expect(heldClassIds).not.toContain(1001);

        // Concurrent INSERT on same group for same teacher blocks on 1003(group_id) (zero lock inversion)
        await t2.query('BEGIN');
        const t2InsertPromise = t2.query(
          `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
           VALUES ($1, $2, $3)`,
          [gId, tOldId, clashAtIso],
        );

        await waitForAdvisoryLockWait(t2Pid, 1003);

        // T1 completes closePrevious INSERT and commits cleanly without 40P01
        await t1.query(
          `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
           VALUES ($1, $2, $3)`,
          [gId, tNewId, closeAtIso],
        );
        await t1.query('COMMIT');

        // T2 unblocks and fails cleanly on GiST exclusion (23P01), never 40P01
        await expect(t2InsertPromise).rejects.toMatchObject({ code: '23P01' });
        await t2.query('ROLLBACK');
      } finally {
        await t1.end();
        await t2.end();
      }
    }

    // --- H1-C3.2: API closePrevious concurrency — same group & different teachers ---
    {
      const tOrig = await createTeacherInA('c3-sg-0');
      const tCand1 = await createTeacherInA('c3-sg-1');
      const tCand2 = await createTeacherInA('c3-sg-2');
      const gId = await createGroupInA('H1-C3 Diff Teachers');

      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/groups/${gId}/teacher-assignments`,
            headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
            payload: { teacherId: tOrig, effectiveFrom: todayStartIso },
          })
        ).statusCode,
      ).toBe(201);

      const switchAtIso = new Date(Date.now() + 120_000).toISOString();
      const [r1, r2] = await Promise.all([
        app.inject({
          method: 'POST',
          url: `/api/groups/${gId}/teacher-assignments`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { teacherId: tCand1, effectiveFrom: switchAtIso, closePrevious: true },
        }),
        app.inject({
          method: 'POST',
          url: `/api/groups/${gId}/teacher-assignments`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { teacherId: tCand2, effectiveFrom: switchAtIso, closePrevious: true },
        }),
      ]);

      expect(r1.statusCode).not.toBe(500);
      expect(r2.statusCode).not.toBe(500);
      expect([r1.statusCode, r2.statusCode].filter((s) => s === 201).length).toBeGreaterThanOrEqual(
        1,
      );
    }

    // --- H1-C3.3: Different groups with opposite-direction teacher swaps (T1 <-> T2) ---
    {
      const t1Id = await createTeacherInA('c3-swap-1');
      const t2Id = await createTeacherInA('c3-swap-2');
      const g1Id = await createGroupInA('H1-C3 Swap G1', 'ODD', '07:00', '08:00');
      const g2Id = await createGroupInA('H1-C3 Swap G2', 'EVEN', '07:00', '08:00');

      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/groups/${g1Id}/teacher-assignments`,
            headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
            payload: { teacherId: t1Id, effectiveFrom: todayStartIso },
          })
        ).statusCode,
      ).toBe(201);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/groups/${g2Id}/teacher-assignments`,
            headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
            payload: { teacherId: t2Id, effectiveFrom: todayStartIso },
          })
        ).statusCode,
      ).toBe(201);

      const swapAtIso = new Date(Date.now() + 180_000).toISOString();
      const [swap1, swap2] = await Promise.all([
        app.inject({
          method: 'POST',
          url: `/api/groups/${g1Id}/teacher-assignments`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { teacherId: t2Id, effectiveFrom: swapAtIso, closePrevious: true },
        }),
        app.inject({
          method: 'POST',
          url: `/api/groups/${g2Id}/teacher-assignments`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { teacherId: t1Id, effectiveFrom: swapAtIso, closePrevious: true },
        }),
      ]);

      expect(swap1.statusCode).toBe(201);
      expect(swap2.statusCode).toBe(201);
    }

    // --- H1-C3.4: Concurrent closePrevious reassignment vs teacher branch change ---
    {
      const tOldId = await createTeacherInA('c3-br-old');
      const tTargetId = await createTeacherInA('c3-br-target');
      const gId = await createGroupInA('H1-C3 Branch Race', 'ODD', '20:00', '21:00');

      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/groups/${gId}/teacher-assignments`,
            headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
            payload: { teacherId: tOldId, effectiveFrom: todayStartIso },
          })
        ).statusCode,
      ).toBe(201);

      const switchAtIso = new Date(Date.now() + 240_000).toISOString();
      const [reassignRes, moveRes] = await Promise.all([
        app.inject({
          method: 'POST',
          url: `/api/groups/${gId}/teacher-assignments`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { teacherId: tTargetId, effectiveFrom: switchAtIso, closePrevious: true },
        }),
        app.inject({
          method: 'PATCH',
          url: `/api/users/${tTargetId}`,
          headers: { origin: ALLOWED_ORIGIN, cookie: topCookie },
          payload: { branchId: branchBId },
        }),
      ]);

      expect(reassignRes.statusCode).not.toBe(500);
      expect(moveRes.statusCode).not.toBe(500);
      expect((reassignRes.statusCode === 201) !== (moveRes.statusCode === 200)).toBe(true);

      const violationCheck = await pgCtx.adminPool.query(
        `SELECT 1
           FROM group_teacher_assignments gta
           JOIN groups g ON g.id = gta.group_id
           JOIN users u ON u.id = gta.teacher_id
          WHERE gta.teacher_id = $1
            AND (gta.effective_to IS NULL OR gta.effective_to > now())
            AND u.branch_id IS DISTINCT FROM g.branch_id`,
        [tTargetId],
      );
      expect(violationCheck.rowCount).toBe(0);
    }

    // --- Verify INSERT lesson-overlap protection remains enforced after migration 0008 ---
    {
      const tOverlapId = await createTeacherInA('c3-ovlp');
      const g1Id = await createGroupInA('H1-C3 Overlap G1', 'ODD', '10:00', '11:00');
      const g2Id = await createGroupInA('H1-C3 Overlap G2', 'ODD', '10:00', '11:00');

      const tomorrow = tashkentDateOffset(1);
      for (const gid of [g1Id, g2Id]) {
        await pgCtx.adminPool.query(
          `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at, status)
           VALUES ($1, $2::date, ($2 || ' 10:00:00')::timestamp AT TIME ZONE 'Asia/Tashkent',
                   ($2 || ' 11:00:00')::timestamp AT TIME ZONE 'Asia/Tashkent', 'SCHEDULED')`,
          [gid, tomorrow],
        );
      }

      const firstAssign = await app.inject({
        method: 'POST',
        url: `/api/groups/${g1Id}/teacher-assignments`,
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: { teacherId: tOverlapId, effectiveFrom: todayStartIso },
      });
      expect(firstAssign.statusCode).toBe(201);

      const overlapAssign = await app.inject({
        method: 'POST',
        url: `/api/groups/${g2Id}/teacher-assignments`,
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: { teacherId: tOverlapId, effectiveFrom: todayStartIso },
      });
      expect(overlapAssign.statusCode).toBe(409);
      expect(overlapAssign.json().error).toBe('TEACHER_LESSON_OVERLAP');
    }
  });

  it('Migration 0009 (F-H1 + F-M3): deterministic PostgreSQL 16 concurrency barriers, GM close, and GTA close cycle-freedom', async () => {
    const baACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);
    const todayStartIso = `${tashkentDateOffset(0)}T00:00:00+05:00`;

    const openClient = async (): Promise<{ client: pg.Client; pid: number }> => {
      const client = new pg.Client({
        connectionString: pgCtx.appDatabaseUrl,
        options: '-c timezone=Asia/Tashkent',
      });
      await client.connect();
      const pidRes = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      return { client, pid: pidRes.rows[0]!.pid };
    };

    const waitForAdvisoryLockWait = async (
      blockedPid: number,
      classid: number,
      timeoutMs = 3000,
    ): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const res = await pgCtx.adminPool.query<{ waiting: boolean }>(
          `SELECT EXISTS (
             SELECT 1
               FROM pg_locks
              WHERE pid = $1
                AND locktype = 'advisory'
                AND classid = $2
                AND NOT granted
           ) AS waiting`,
          [blockedPid, classid],
        );
        if (res.rows[0]?.waiting) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      const diag = await pgCtx.adminPool.query(
        `SELECT pid, locktype, classid, objid, granted, mode FROM pg_locks WHERE pid = $1`,
        [blockedPid],
      );
      throw new Error(
        `Timed out waiting for pid ${blockedPid} to block on advisory lock classid=${classid}. Locks: ${JSON.stringify(diag.rows)}`,
      );
    };

    const createSubjectInA = async (name: string): Promise<string> => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/subjects',
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: { name },
      });
      expect(res.statusCode).toBe(201);
      return res.json().subject.id as string;
    };

    const createTeacherInA = async (suffix: string): Promise<string> => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/users',
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: {
          email: `m0009.t.${suffix}@educore.uz`,
          fullName: `M0009 Teacher ${suffix}`,
          password: randomPassword(),
          role: 'TEACHER',
        },
      });
      expect(res.statusCode).toBe(201);
      return res.json().user.id as string;
    };

    const createStudentInA = async (name: string): Promise<string> => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/students',
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: { fullName: name },
      });
      expect(res.statusCode).toBe(201);
      return res.json().student.id as string;
    };

    const createGroupInA = async (
      name: string,
      subjId: string = subjectAId,
      scheduleDays: 'ODD' | 'EVEN' = 'ODD',
      startTime = '08:00',
      endTime = '10:00',
    ): Promise<string> => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/groups',
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: { subjectId: subjId, name, scheduleDays, startTime, endTime },
      });
      expect(res.statusCode).toBe(201);
      return res.json().group.id as string;
    };

    const secondSubjectAId = await createSubjectInA('M0009 Informatika');
    const raceDate = tashkentDateOffset(12);
    const slotStart = `${raceDate}T09:00:00+05:00`;
    const slotEnd = `${raceDate}T10:30:00+05:00`;

    // --- 1A. Lesson INSERT first vs GTA INSERT (F-H1-A) ---
    {
      const tId = await createTeacherInA('fh1a');
      const g1Id = await createGroupInA('M0009 FH1A G1');
      const g2Id = await createGroupInA('M0009 FH1A G2');

      await pgCtx.appConn.pool.query(
        `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from) VALUES ($1, $2, $3)`,
        [g2Id, tId, todayStartIso],
      );
      await pgCtx.appConn.pool.query(
        `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
         VALUES ($1, $2, $3, $4)`,
        [g2Id, raceDate, slotStart, slotEnd],
      );

      const { client: t1 } = await openClient();
      const { client: t2, pid: t2Pid } = await openClient();
      try {
        await t1.query('BEGIN');
        await t1.query(
          `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
           VALUES ($1, $2, $3, $4)`,
          [g1Id, raceDate, slotStart, slotEnd],
        );

        await t2.query('BEGIN');
        const t2GtaPromise = t2.query(
          `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
           VALUES ($1, $2, $3)`,
          [g1Id, tId, todayStartIso],
        );

        await waitForAdvisoryLockWait(t2Pid, 1003);
        await t1.query('COMMIT');

        await expect(t2GtaPromise).rejects.toMatchObject({
          code: '23P01',
          message: expect.stringMatching(/TEACHER_LESSON_OVERLAP/i),
        });
        await t2.query('ROLLBACK');
      } finally {
        await t1.end();
        await t2.end();
      }
    }

    // --- 1B. GTA INSERT first vs Lesson INSERT (F-H1-B) ---
    {
      const tId = await createTeacherInA('fh1b');
      const g1Id = await createGroupInA('M0009 FH1B G1');
      const g2Id = await createGroupInA('M0009 FH1B G2');

      await pgCtx.appConn.pool.query(
        `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from) VALUES ($1, $2, $3)`,
        [g2Id, tId, todayStartIso],
      );
      await pgCtx.appConn.pool.query(
        `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
         VALUES ($1, $2, $3, $4)`,
        [g2Id, raceDate, slotStart, slotEnd],
      );

      const { client: t1 } = await openClient();
      const { client: t2, pid: t2Pid } = await openClient();
      try {
        await t1.query('BEGIN');
        await t1.query(
          `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
           VALUES ($1, $2, $3)`,
          [g1Id, tId, todayStartIso],
        );

        await t2.query('BEGIN');
        const t2LessonPromise = t2.query(
          `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
           VALUES ($1, $2, $3, $4)`,
          [g1Id, raceDate, slotStart, slotEnd],
        );

        await waitForAdvisoryLockWait(t2Pid, 1003);
        await t1.query('COMMIT');

        await expect(t2LessonPromise).rejects.toMatchObject({
          code: '23P01',
          message: expect.stringMatching(/TEACHER_LESSON_OVERLAP/i),
        });
        await t2.query('ROLLBACK');
      } finally {
        await t1.end();
        await t2.end();
      }
    }

    // --- 2A. Lesson INSERT first vs GM INSERT (F-H1-C) ---
    {
      const sId = await createStudentInA('M0009 Student FH1C');
      const g1Id = await createGroupInA('M0009 FH1C G1', subjectAId);
      const g2Id = await createGroupInA('M0009 FH1C G2', secondSubjectAId);

      await pgCtx.appConn.pool.query(
        `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
         VALUES ($1, $2, $3, $4, $5)`,
        [branchAId, sId, g2Id, secondSubjectAId, todayStartIso],
      );
      await pgCtx.appConn.pool.query(
        `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
         VALUES ($1, $2, $3, $4)`,
        [g2Id, raceDate, slotStart, slotEnd],
      );

      const { client: t1 } = await openClient();
      const { client: t2, pid: t2Pid } = await openClient();
      try {
        await t1.query('BEGIN');
        await t1.query(
          `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
           VALUES ($1, $2, $3, $4)`,
          [g1Id, raceDate, slotStart, slotEnd],
        );

        await t2.query('BEGIN');
        const t2GmPromise = t2.query(
          `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
           VALUES ($1, $2, $3, $4, $5)`,
          [branchAId, sId, g1Id, subjectAId, todayStartIso],
        );

        await waitForAdvisoryLockWait(t2Pid, 1003);
        await t1.query('COMMIT');

        await expect(t2GmPromise).rejects.toMatchObject({
          code: '23P01',
          message: expect.stringMatching(/STUDENT_LESSON_OVERLAP/i),
        });
        await t2.query('ROLLBACK');
      } finally {
        await t1.end();
        await t2.end();
      }
    }

    // --- 2B. GM INSERT first vs Lesson INSERT (F-H1-D) ---
    {
      const sId = await createStudentInA('M0009 Student FH1D');
      const g1Id = await createGroupInA('M0009 FH1D G1', subjectAId);
      const g2Id = await createGroupInA('M0009 FH1D G2', secondSubjectAId);

      await pgCtx.appConn.pool.query(
        `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
         VALUES ($1, $2, $3, $4, $5)`,
        [branchAId, sId, g2Id, secondSubjectAId, todayStartIso],
      );
      await pgCtx.appConn.pool.query(
        `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
         VALUES ($1, $2, $3, $4)`,
        [g2Id, raceDate, slotStart, slotEnd],
      );

      const { client: t1 } = await openClient();
      const { client: t2, pid: t2Pid } = await openClient();
      try {
        await t1.query('BEGIN');
        await t1.query(
          `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
           VALUES ($1, $2, $3, $4, $5)`,
          [branchAId, sId, g1Id, subjectAId, todayStartIso],
        );

        await t2.query('BEGIN');
        const t2LessonPromise = t2.query(
          `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
           VALUES ($1, $2, $3, $4)`,
          [g1Id, raceDate, slotStart, slotEnd],
        );

        await waitForAdvisoryLockWait(t2Pid, 1003);
        await t1.query('COMMIT');

        await expect(t2LessonPromise).rejects.toMatchObject({
          code: '23P01',
          message: expect.stringMatching(/STUDENT_LESSON_OVERLAP/i),
        });
        await t2.query('ROLLBACK');
      } finally {
        await t1.end();
        await t2.end();
      }
    }

    // --- 3. Advisory-lock rollback release (F-H1-E) ---
    {
      const sId = await createStudentInA('M0009 Student Rollback');
      const g1Id = await createGroupInA('M0009 Rollback G1', subjectAId);
      const g2Id = await createGroupInA('M0009 Rollback G2', secondSubjectAId);

      await pgCtx.appConn.pool.query(
        `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
         VALUES ($1, $2, $3, $4, $5)`,
        [branchAId, sId, g2Id, secondSubjectAId, todayStartIso],
      );
      await pgCtx.appConn.pool.query(
        `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
         VALUES ($1, $2, $3, $4)`,
        [g2Id, raceDate, slotStart, slotEnd],
      );

      const { client: t1 } = await openClient();
      const { client: t2, pid: t2Pid } = await openClient();
      try {
        await t1.query('BEGIN');
        await t1.query(
          `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
           VALUES ($1, $2, $3, $4, $5)`,
          [branchAId, sId, g1Id, subjectAId, todayStartIso],
        );

        await t2.query('BEGIN');
        const t2LessonPromise = t2.query(
          `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
           VALUES ($1, $2, $3, $4) RETURNING id`,
          [g1Id, raceDate, slotStart, slotEnd],
        );

        await waitForAdvisoryLockWait(t2Pid, 1003);
        await t1.query('ROLLBACK');

        const res = await t2LessonPromise;
        expect(res.rowCount).toBe(1);
        await t2.query('COMMIT');
      } finally {
        await t1.end();
        await t2.end();
      }
    }

    // --- 4. Concurrent same-group overlapping lesson INSERT (F-H1-F) ---
    {
      const gId = await createGroupInA('M0009 Same Group Overlap');
      const { client: t1 } = await openClient();
      const { client: t2, pid: t2Pid } = await openClient();
      try {
        await t1.query('BEGIN');
        await t1.query(
          `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
           VALUES ($1, $2, $3, $4)`,
          [gId, raceDate, `${raceDate}T09:00:00+05:00`, `${raceDate}T10:30:00+05:00`],
        );

        await t2.query('BEGIN');
        const t2OverlapPromise = t2.query(
          `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
           VALUES ($1, $2, $3, $4)`,
          [gId, raceDate, `${raceDate}T09:30:00+05:00`, `${raceDate}T11:00:00+05:00`],
        );

        await waitForAdvisoryLockWait(t2Pid, 1003);
        await t1.query('COMMIT');

        await expect(t2OverlapPromise).rejects.toMatchObject({ code: '23P01' });
        await t2.query('ROLLBACK');
      } finally {
        await t1.end();
        await t2.end();
      }
    }

    // --- 5. GM close acquires neither 1002 nor 1003 (F-M3) ---
    {
      const sId = await createStudentInA('M0009 Student GMClose');
      const gId = await createGroupInA('M0009 GMClose G', subjectAId);
      const memId = (
        await pgCtx.appConn.pool.query<{ id: string }>(
          `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
           VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [branchAId, sId, gId, subjectAId, todayStartIso],
        )
      ).rows[0]!.id;

      const { client: t1, pid: t1Pid } = await openClient();
      try {
        await t1.query('BEGIN');
        await t1.query(
          `UPDATE group_memberships SET effective_to = now() + interval '1 day' WHERE id = $1`,
          [memId],
        );

        const heldLocks = await pgCtx.adminPool.query<{ classid: number }>(
          `SELECT DISTINCT classid
             FROM pg_locks
            WHERE pid = $1
              AND locktype = 'advisory'
              AND granted = true`,
          [t1Pid],
        );
        const classIds = heldLocks.rows.map((r) => r.classid);
        expect(classIds).not.toContain(1002);
        expect(classIds).not.toContain(1003);
        await t1.query('COMMIT');
      } finally {
        await t1.end();
      }
    }

    // --- 6. GTA close exception (row(GTA) -> 1003) cycle-freedom proof ---
    {
      const tOrigId = await createTeacherInA('gta-exc-1');
      const tNewId = await createTeacherInA('gta-exc-2');
      const gId = await createGroupInA('M0009 GTA Exc G');
      const gtaId = (
        await pgCtx.appConn.pool.query<{ id: string }>(
          `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
           VALUES ($1, $2, $3) RETURNING id`,
          [gId, tOrigId, todayStartIso],
        )
      ).rows[0]!.id;

      const { client: t1 } = await openClient();
      const { client: t2 } = await openClient();
      try {
        // t1 holds FOR NO KEY UPDATE on row(GTA) (same tuple lock ExecUpdate takes before BEFORE UPDATE)
        await t1.query('BEGIN');
        await t1.query(`SELECT id FROM group_teacher_assignments WHERE id = $1 FOR NO KEY UPDATE`, [
          gtaId,
        ]);

        // t2 acquires 1003(G) in BEFORE INSERT and hits GiST exclusion on GTA_old (HEAP_XMAX_IS_LOCKED_ONLY):
        // must reject immediately with 23P01 without blocking on t1 or causing 40P01
        await t2.query('BEGIN');
        await expect(
          t2.query(
            `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
             VALUES ($1, $2, $3)`,
            [gId, tNewId, todayStartIso],
          ),
        ).rejects.toMatchObject({ code: '23P01' });
        await t2.query('ROLLBACK');

        // t1 proceeds to close GTA_old and commits cleanly
        await t1.query(
          `UPDATE group_teacher_assignments SET effective_to = now() + interval '1 hour' WHERE id = $1`,
          [gtaId],
        );
        await t1.query('COMMIT');
      } finally {
        await t1.end();
        await t2.end();
      }
    }
  });

  it('Migration 0009 (Route Pre-Locking): group PATCH vs reschedule, handoff batch lock, idempotent generate, and concurrent partial group PATCHes', async () => {
    const baACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);
    const todayStartIso = `${tashkentDateOffset(0)}T00:00:00+05:00`;

    const openClient = async (): Promise<{ client: pg.Client; pid: number }> => {
      const client = new pg.Client({
        connectionString: pgCtx.appDatabaseUrl,
        options: '-c timezone=Asia/Tashkent',
      });
      await client.connect();
      const pidRes = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      return { client, pid: pidRes.rows[0]!.pid };
    };

    const waitForWaiterCount = async (
      classid: number,
      expectedCount: number,
      timeoutMs = 4000,
    ): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const res = await pgCtx.adminPool.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt
             FROM pg_locks
            WHERE locktype = 'advisory'
              AND classid = $1
              AND NOT granted`,
          [classid],
        );
        if (Number(res.rows[0]?.cnt ?? 0) >= expectedCount) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      const diag = await pgCtx.adminPool.query(
        `SELECT pid, locktype, classid, objid, granted, mode FROM pg_locks WHERE locktype = 'advisory' AND classid = $1`,
        [classid],
      );
      throw new Error(
        `Timed out waiting for ${expectedCount} waiters on classid=${classid}. Advisory locks: ${JSON.stringify(diag.rows)}`,
      );
    };

    const waitForTupleWaiterCount = async (
      relName: string,
      expectedCount: number,
      timeoutMs = 4000,
    ): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const res = await pgCtx.adminPool.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt
             FROM pg_locks l
             JOIN pg_stat_activity a ON a.pid = l.pid
            WHERE l.granted = false
              AND l.locktype IN ('tuple', 'transactionid')
              AND a.query ILIKE $1`,
          [`%${relName}%`],
        );
        if (Number(res.rows[0]?.cnt ?? 0) >= expectedCount) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      const diag = await pgCtx.adminPool.query(
        `SELECT l.pid, l.locktype, l.granted, l.mode, a.query
           FROM pg_locks l
           JOIN pg_stat_activity a ON a.pid = l.pid
          WHERE l.granted = false`,
      );
      throw new Error(
        `Timed out waiting for ${expectedCount} row waiters on ${relName}. Waiting locks: ${JSON.stringify(diag.rows)}`,
      );
    };

    const createGroupInA = async (
      name: string,
      scheduleDays: 'ODD' | 'EVEN' = 'ODD',
      startTime = '08:00',
      endTime = '10:00',
    ): Promise<string> => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/groups',
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: { subjectId: subjectAId, name, scheduleDays, startTime, endTime },
      });
      expect(res.statusCode).toBe(201);
      return res.json().group.id as string;
    };

    const createTeacherInA = async (suffix: string): Promise<string> => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/users',
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: {
          email: `m0009.rt.${suffix}@educore.uz`,
          fullName: `M0009 Route Teacher ${suffix}`,
          password: randomPassword(),
          role: 'TEACHER',
        },
      });
      expect(res.statusCode).toBe(201);
      return res.json().user.id as string;
    };

    const createStudentInA = async (name: string): Promise<string> => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/students',
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: { fullName: name },
      });
      expect(res.statusCode).toBe(201);
      return res.json().student.id as string;
    };

    // --- 7. Group PATCH vs Lesson RESCHEDULED + replacement race ---
    {
      const gId = await createGroupInA('M0009 Patch vs Resched', 'ODD', '08:00', '09:30');
      const d1 = tashkentDateOffset(14);
      const d2 = tashkentDateOffset(16);
      const dRep = tashkentDateOffset(17);

      const l1Id = (
        await pgCtx.appConn.pool.query<{ id: string }>(
          `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
           VALUES ($1, $2, $3, $4) RETURNING id`,
          [gId, d1, `${d1}T08:00:00+05:00`, `${d1}T09:30:00+05:00`],
        )
      ).rows[0]!.id;
      const l2Id = (
        await pgCtx.appConn.pool.query<{ id: string }>(
          `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
           VALUES ($1, $2, $3, $4) RETURNING id`,
          [gId, d2, `${d2}T08:00:00+05:00`, `${d2}T09:30:00+05:00`],
        )
      ).rows[0]!.id;

      const { client: blocker } = await openClient();
      try {
        await blocker.query('BEGIN');
        await blocker.query(`SELECT pg_advisory_xact_lock(1003, hashtext($1::text))`, [gId]);

        const patchGroupPromise = app.inject({
          method: 'PATCH',
          url: `/api/groups/${gId}`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { startTime: '09:00', endTime: '10:30' },
        });
        const reschedPromise = app.inject({
          method: 'PATCH',
          url: `/api/lessons/${l2Id}`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: {
            status: 'RESCHEDULED',
            replacement: {
              lessonDate: dRep,
              scheduledStartAt: `${dRep}T14:00:00+05:00`,
              scheduledEndAt: `${dRep}T15:30:00+05:00`,
            },
          },
        });

        await waitForWaiterCount(1003, 2);
        await blocker.query('ROLLBACK');

        const [patchGroupRes, reschedRes] = await Promise.all([patchGroupPromise, reschedPromise]);
        expect(patchGroupRes.statusCode).toBe(200);
        expect(reschedRes.statusCode).toBe(200);

        const l1Check = await pgCtx.appConn.pool.query<{ start_hhmm: string; end_hhmm: string }>(
          `SELECT to_char(scheduled_start_at AT TIME ZONE 'Asia/Tashkent', 'HH24:MI') AS start_hhmm,
                  to_char(scheduled_end_at AT TIME ZONE 'Asia/Tashkent', 'HH24:MI') AS end_hhmm
             FROM lessons WHERE id = $1`,
          [l1Id],
        );
        expect(l1Check.rows[0]).toEqual({ start_hhmm: '09:00', end_hhmm: '10:30' });

        const l2Check = await pgCtx.appConn.pool.query<{ status: string }>(
          `SELECT status::text FROM lessons WHERE id = $1`,
          [l2Id],
        );
        expect(l2Check.rows[0]?.status).toBe('RESCHEDULED');
      } finally {
        await blocker.end();
      }
    }

    // --- 8. Multi-lesson teacher/student handoff lock inversion (1002 -> 1001 & T2 -> T1) ---
    {
      const [tLow, tHigh] = [
        await createTeacherInA('ho-1'),
        await createTeacherInA('ho-2'),
      ].sort();
      const [sLow, sHigh] = [
        await createStudentInA('M0009 HO Student 1'),
        await createStudentInA('M0009 HO Student 2'),
      ].sort();

      const otherSubjRes = await app.inject({
        method: 'POST',
        url: '/api/subjects',
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: { name: 'M0009 Handoff Subject 2' },
      });
      expect(otherSubjRes.statusCode).toBe(201);
      const otherSubjId = otherSubjRes.json().subject.id as string;

      const g1Id = await createGroupInA('M0009 Handoff G1', 'ODD', '07:00', '08:00');
      const g2Res = await app.inject({
        method: 'POST',
        url: '/api/groups',
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: {
          subjectId: otherSubjId,
          name: 'M0009 Handoff G2',
          scheduleDays: 'ODD',
          startTime: '17:00',
          endTime: '18:00',
        },
      });
      expect(g2Res.statusCode).toBe(201);
      const g2Id = g2Res.json().group.id as string;

      // G1 hands off teacher from tHigh -> tLow midway through the generation window
      const handoffDate = tashkentDateOffset(26);
      const handoffIso = `${handoffDate}T00:00:00+05:00`;
      await pgCtx.appConn.pool.query(
        `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from, effective_to)
         VALUES ($1, $2, $3, $4)`,
        [g1Id, tHigh!, todayStartIso, handoffIso],
      );
      await pgCtx.appConn.pool.query(
        `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
         VALUES ($1, $2, $3)`,
        [g1Id, tLow!, handoffIso],
      );
      await pgCtx.appConn.pool.query(
        `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from, effective_to)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [branchAId, sHigh!, g1Id, subjectAId, todayStartIso, handoffIso],
      );
      await pgCtx.appConn.pool.query(
        `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
         VALUES ($1, $2, $3, $4, $5)`,
        [branchAId, sLow!, g1Id, subjectAId, handoffIso],
      );

      // G2 has tLow and both students on non-overlapping 17:00-18:00
      await pgCtx.appConn.pool.query(
        `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
         VALUES ($1, $2, $3)`,
        [g2Id, tLow!, todayStartIso],
      );
      for (const sId of [sLow!, sHigh!]) {
        await pgCtx.appConn.pool.query(
          `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
           VALUES ($1, $2, $3, $4, $5)`,
          [branchAId, sId, g2Id, otherSubjId, todayStartIso],
        );
      }

      const fromDate = tashkentDateOffset(22);
      const toDate = tashkentDateOffset(30);
      const g2LessonDate = tashkentDateOffset(27);

      // Synchronize on tLow (1001) so both G1 generate and G2 insert contend on tLow and students simultaneously
      const { client: blocker } = await openClient();
      try {
        await blocker.query('BEGIN');
        await blocker.query(`SELECT pg_advisory_xact_lock(1001, hashtext($1::text))`, [tLow!]);

        const genG1Promise = app.inject({
          method: 'POST',
          url: `/api/groups/${g1Id}/lessons/generate`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { fromDate, toDate },
        });
        const insertG2Promise = app.inject({
          method: 'POST',
          url: `/api/groups/${g2Id}/lessons`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: {
            lessonDate: g2LessonDate,
            scheduledStartAt: `${g2LessonDate}T17:00:00+05:00`,
            scheduledEndAt: `${g2LessonDate}T18:00:00+05:00`,
          },
        });

        await waitForWaiterCount(1001, 2);
        await blocker.query('ROLLBACK');

        const [genRes, insRes] = await Promise.all([genG1Promise, insertG2Promise]);
        expect(genRes.statusCode).toBe(201);
        expect(insRes.statusCode).toBe(201);
        expect(genRes.json().items.length).toBeGreaterThanOrEqual(3);
      } finally {
        await blocker.end();
      }
    }

    // --- 9. Concurrent identical lesson generation (idempotent under 1003) ---
    {
      const gId = await createGroupInA('M0009 Concurrent Generate', 'EVEN', '13:00', '14:30');
      const fromDate = tashkentDateOffset(32);
      const toDate = tashkentDateOffset(40);

      const { client: blocker } = await openClient();
      try {
        await blocker.query('BEGIN');
        await blocker.query(`SELECT pg_advisory_xact_lock(1003, hashtext($1::text))`, [gId]);

        const gen1Promise = app.inject({
          method: 'POST',
          url: `/api/groups/${gId}/lessons/generate`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { fromDate, toDate },
        });
        const gen2Promise = app.inject({
          method: 'POST',
          url: `/api/groups/${gId}/lessons/generate`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { fromDate, toDate },
        });

        await waitForWaiterCount(1003, 2);
        await blocker.query('ROLLBACK');

        const [gen1Res, gen2Res] = await Promise.all([gen1Promise, gen2Promise]);
        expect(gen1Res.statusCode).toBe(201);
        expect(gen2Res.statusCode).toBe(201);

        const counts = [gen1Res.json().items.length, gen2Res.json().items.length].sort(
          (a, b) => a - b,
        );
        expect(counts[0]).toBe(0);
        expect(counts[1]).toBeGreaterThanOrEqual(3);

        const dbCount = await pgCtx.appConn.pool.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt FROM lessons WHERE group_id = $1`,
          [gId],
        );
        expect(Number(dbCount.rows[0]?.cnt ?? 0)).toBe(counts[1]);
      } finally {
        await blocker.end();
      }
    }

    // --- 10. Concurrent partial group PATCH (08:00-10:00 -> Tx1 startTime 09:00, Tx2 endTime 11:00) ---
    {
      const gId = await createGroupInA('M0009 Partial Patch', 'ODD', '08:00', '10:00');
      const futureDate = tashkentDateOffset(42);
      const lessonId = (
        await pgCtx.appConn.pool.query<{ id: string }>(
          `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
           VALUES ($1, $2, $3, $4) RETURNING id`,
          [gId, futureDate, `${futureDate}T08:00:00+05:00`, `${futureDate}T10:00:00+05:00`],
        )
      ).rows[0]!.id;

      const { client: blocker } = await openClient();
      try {
        await blocker.query('BEGIN');
        await blocker.query(`SELECT pg_advisory_xact_lock(1003, hashtext($1::text))`, [gId]);

        const tx1Promise = app.inject({
          method: 'PATCH',
          url: `/api/groups/${gId}`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { startTime: '09:00' },
        });
        const tx2Promise = app.inject({
          method: 'PATCH',
          url: `/api/groups/${gId}`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { endTime: '11:00' },
        });

        await waitForWaiterCount(1003, 2);
        await blocker.query('ROLLBACK');

        const [tx1Res, tx2Res] = await Promise.all([tx1Promise, tx2Promise]);
        expect(tx1Res.statusCode).toBe(200);
        expect(tx2Res.statusCode).toBe(200);

        const groupRow = await pgCtx.appConn.pool.query<{ start_time: string; end_time: string }>(
          `SELECT start_time::text, end_time::text FROM groups WHERE id = $1`,
          [gId],
        );
        expect(groupRow.rows[0]).toEqual({ start_time: '09:00:00', end_time: '11:00:00' });

        const lessonRow = await pgCtx.appConn.pool.query<{ start_hhmm: string; end_hhmm: string }>(
          `SELECT to_char(scheduled_start_at AT TIME ZONE 'Asia/Tashkent', 'HH24:MI') AS start_hhmm,
                  to_char(scheduled_end_at AT TIME ZONE 'Asia/Tashkent', 'HH24:MI') AS end_hhmm
             FROM lessons WHERE id = $1`,
          [lessonId],
        );
        expect(lessonRow.rows[0]).toEqual({ start_hhmm: '09:00', end_hhmm: '11:00' });
      } finally {
        await blocker.end();
      }
    }

    // --- 11. Concurrent name-only PATCH and schedule PATCH preserve both changes ---
    {
      const gId = await createGroupInA('M0009 Name vs Schedule', 'EVEN', '08:00', '10:00');
      const futureDate = tashkentDateOffset(44);
      const lessonId = (
        await pgCtx.appConn.pool.query<{ id: string }>(
          `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
           VALUES ($1, $2, $3, $4) RETURNING id`,
          [gId, futureDate, `${futureDate}T08:00:00+05:00`, `${futureDate}T10:00:00+05:00`],
        )
      ).rows[0]!.id;

      const { client: blocker } = await openClient();
      try {
        // Hold FOR NO KEY UPDATE on the group row so both PATCHes pass pre-tx read and block on groups(id)
        await blocker.query('BEGIN');
        await blocker.query(`SELECT id FROM groups WHERE id = $1 FOR NO KEY UPDATE`, [gId]);

        const namePatchPromise = app.inject({
          method: 'PATCH',
          url: `/api/groups/${gId}`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { name: 'M0009 Name Updated' },
        });
        const schedPatchPromise = app.inject({
          method: 'PATCH',
          url: `/api/groups/${gId}`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { startTime: '09:30' },
        });

        await waitForTupleWaiterCount('groups', 2);
        await blocker.query('ROLLBACK');

        const [nameRes, schedRes] = await Promise.all([namePatchPromise, schedPatchPromise]);
        expect(nameRes.statusCode).toBe(200);
        expect(schedRes.statusCode).toBe(200);

        const groupRow = await pgCtx.appConn.pool.query<{
          name: string;
          start_time: string;
          end_time: string;
        }>(`SELECT name, start_time::text, end_time::text FROM groups WHERE id = $1`, [gId]);
        expect(groupRow.rows[0]).toEqual({
          name: 'M0009 Name Updated',
          start_time: '09:30:00',
          end_time: '10:00:00',
        });

        const lessonRow = await pgCtx.appConn.pool.query<{ start_hhmm: string; end_hhmm: string }>(
          `SELECT to_char(scheduled_start_at AT TIME ZONE 'Asia/Tashkent', 'HH24:MI') AS start_hhmm,
                  to_char(scheduled_end_at AT TIME ZONE 'Asia/Tashkent', 'HH24:MI') AS end_hhmm
             FROM lessons WHERE id = $1`,
          [lessonId],
        );
        expect(lessonRow.rows[0]).toEqual({ start_hhmm: '09:30', end_hhmm: '10:00' });
      } finally {
        await blocker.end();
      }
    }
  });

  it('Hardening Tasks B & C: rejects CANCELLED/RESCHEDULED reactivation (55000) even under concurrency, and verifies SCHEDULED->COMPLETED acquires no advisory locks', async () => {
    const baACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);
    const todayStartIso = `${tashkentDateOffset(0)}T00:00:00+05:00`;

    const openClient = async (): Promise<{ client: pg.Client; pid: number }> => {
      const client = new pg.Client({
        connectionString: pgCtx.appDatabaseUrl,
        options: '-c timezone=Asia/Tashkent',
      });
      await client.connect();
      const pidRes = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      return { client, pid: pidRes.rows[0]!.pid };
    };

    const localSubjRes = await app.inject({
      method: 'POST',
      url: '/api/subjects',
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { name: 'Hardening BC Subject' },
    });
    expect(localSubjRes.statusCode).toBe(201);
    const localSubjectAId = localSubjRes.json().subject.id as string;

    const createGroupInA = async (
      name: string,
      startTime = '08:00',
      endTime = '09:30',
    ): Promise<string> => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/groups',
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: { subjectId: localSubjectAId, name, scheduleDays: 'ODD', startTime, endTime },
      });
      expect(res.statusCode).toBe(201);
      return res.json().group.id as string;
    };

    const createTeacherInA = async (suffix: string): Promise<string> => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/users',
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: {
          email: `hardening.bc.${suffix}@educore.uz`,
          fullName: `Hardening BC Teacher ${suffix}`,
          password: randomPassword(),
          role: 'TEACHER',
        },
      });
      expect(res.statusCode).toBe(201);
      return res.json().user.id as string;
    };

    const createStudentInA = async (name: string): Promise<string> => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/students',
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: { fullName: name },
      });
      expect(res.statusCode).toBe(201);
      return res.json().student.id as string;
    };

    // --- Task B.1 & B.2: CANCELLED->SCHEDULED and RESCHEDULED->SCHEDULED WITH overlapping active lesson ---
    {
      const gId = await createGroupInA('Hardening B Overlap G');
      const d1 = tashkentDateOffset(46);
      const d2 = tashkentDateOffset(47);

      const cancelledId = (
        await pgCtx.appConn.pool.query<{ id: string }>(
          `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
           VALUES ($1, $2, $3, $4) RETURNING id`,
          [gId, d1, `${d1}T08:00:00+05:00`, `${d1}T09:30:00+05:00`],
        )
      ).rows[0]!.id;
      await pgCtx.appConn.pool.query(`UPDATE lessons SET status = 'CANCELLED' WHERE id = $1`, [
        cancelledId,
      ]);

      // Active overlapping lesson on same slot (allowed because previous was CANCELLED)
      await pgCtx.appConn.pool.query(
        `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
         VALUES ($1, $2, $3, $4)`,
        [gId, d1, `${d1}T08:00:00+05:00`, `${d1}T09:30:00+05:00`],
      );

      await expect(
        pgCtx.appConn.pool.query(`UPDATE lessons SET status = 'SCHEDULED' WHERE id = $1`, [
          cancelledId,
        ]),
      ).rejects.toMatchObject({
        code: '55000',
        message: expect.stringMatching(/Lesson status CANCELLED is final/i),
      });

      const rescheduledId = (
        await pgCtx.appConn.pool.query<{ id: string }>(
          `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
           VALUES ($1, $2, $3, $4) RETURNING id`,
          [gId, d2, `${d2}T08:00:00+05:00`, `${d2}T09:30:00+05:00`],
        )
      ).rows[0]!.id;
      await pgCtx.appConn.pool.query(`UPDATE lessons SET status = 'RESCHEDULED' WHERE id = $1`, [
        rescheduledId,
      ]);

      // Active overlapping lesson on same slot
      await pgCtx.appConn.pool.query(
        `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
         VALUES ($1, $2, $3, $4)`,
        [gId, d2, `${d2}T08:00:00+05:00`, `${d2}T09:30:00+05:00`],
      );

      await expect(
        pgCtx.appConn.pool.query(`UPDATE lessons SET status = 'SCHEDULED' WHERE id = $1`, [
          rescheduledId,
        ]),
      ).rejects.toMatchObject({
        code: '55000',
        message: expect.stringMatching(/Lesson status RESCHEDULED is final/i),
      });
    }

    // --- Task B.3: CANCELLED->SCHEDULED and RESCHEDULED->SCHEDULED WITHOUT overlapping lesson ---
    {
      const gId = await createGroupInA('Hardening B NoOverlap G');
      const d1 = tashkentDateOffset(48);
      const d2 = tashkentDateOffset(49);

      const cancelledId = (
        await pgCtx.appConn.pool.query<{ id: string }>(
          `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
           VALUES ($1, $2, $3, $4) RETURNING id`,
          [gId, d1, `${d1}T08:00:00+05:00`, `${d1}T09:30:00+05:00`],
        )
      ).rows[0]!.id;
      await pgCtx.appConn.pool.query(`UPDATE lessons SET status = 'CANCELLED' WHERE id = $1`, [
        cancelledId,
      ]);

      const rescheduledId = (
        await pgCtx.appConn.pool.query<{ id: string }>(
          `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
           VALUES ($1, $2, $3, $4) RETURNING id`,
          [gId, d2, `${d2}T08:00:00+05:00`, `${d2}T09:30:00+05:00`],
        )
      ).rows[0]!.id;
      await pgCtx.appConn.pool.query(`UPDATE lessons SET status = 'RESCHEDULED' WHERE id = $1`, [
        rescheduledId,
      ]);

      await expect(
        pgCtx.appConn.pool.query(`UPDATE lessons SET status = 'SCHEDULED' WHERE id = $1`, [
          cancelledId,
        ]),
      ).rejects.toMatchObject({ code: '55000' });

      await expect(
        pgCtx.appConn.pool.query(`UPDATE lessons SET status = 'SCHEDULED' WHERE id = $1`, [
          rescheduledId,
        ]),
      ).rejects.toMatchObject({ code: '55000' });
    }

    // --- Task B.4: Concurrent reactivation attempt vs overlapping lesson/GTA insertion ---
    {
      const tId = await createTeacherInA('react-conc');
      const g1Id = await createGroupInA('Hardening B Conc G1');
      const g2Id = await createGroupInA('Hardening B Conc G2');
      const d = tashkentDateOffset(50);
      const startIso = `${d}T10:00:00+05:00`;
      const endIso = `${d}T11:30:00+05:00`;

      await pgCtx.appConn.pool.query(
        `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from) VALUES ($1, $2, $3)`,
        [g2Id, tId, todayStartIso],
      );
      await pgCtx.appConn.pool.query(
        `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
         VALUES ($1, $2, $3, $4)`,
        [g2Id, d, startIso, endIso],
      );

      const cancelledG1Id = (
        await pgCtx.appConn.pool.query<{ id: string }>(
          `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
           VALUES ($1, $2, $3, $4) RETURNING id`,
          [g1Id, d, startIso, endIso],
        )
      ).rows[0]!.id;
      await pgCtx.appConn.pool.query(`UPDATE lessons SET status = 'CANCELLED' WHERE id = $1`, [
        cancelledG1Id,
      ]);

      const { client: t1 } = await openClient();
      const { client: t2 } = await openClient();
      try {
        // t1 assigns tId to g1Id (holds 1003(g1Id) + 1001(tId)); allowed because g1Id's lesson is CANCELLED
        await t1.query('BEGIN');
        await t1.query(
          `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
           VALUES ($1, $2, $3)`,
          [g1Id, tId, todayStartIso],
        );

        // Concurrently, t2 attempts to reactivate cancelledG1Id -> must fail immediately with 55000
        await t2.query('BEGIN');
        await expect(
          t2.query(`UPDATE lessons SET status = 'SCHEDULED' WHERE id = $1`, [cancelledG1Id]),
        ).rejects.toMatchObject({ code: '55000' });
        await t2.query('ROLLBACK');

        // t1 commits cleanly; cancelledG1Id remains CANCELLED so zero active teacher overlap exists
        await t1.query('COMMIT');

        const statusRow = await pgCtx.appConn.pool.query<{ status: string }>(
          `SELECT status::text FROM lessons WHERE id = $1`,
          [cancelledG1Id],
        );
        expect(statusRow.rows[0]?.status).toBe('CANCELLED');
      } finally {
        await t1.end();
        await t2.end();
      }
    }

    // --- Task C: Direct-SQL SCHEDULED -> COMPLETED acquires neither 1003, 1001, nor 1002 ---
    {
      const tId = await createTeacherInA('status-only');
      const sId = await createStudentInA('Hardening C Student');
      const gId = await createGroupInA('Hardening C StatusOnly G');
      const d = tashkentDateOffset(0);

      await pgCtx.appConn.pool.query(
        `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from) VALUES ($1, $2, $3)`,
        [gId, tId, todayStartIso],
      );
      await pgCtx.appConn.pool.query(
        `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
         VALUES ($1, $2, $3, $4, $5)`,
        [branchAId, sId, gId, localSubjectAId, todayStartIso],
      );
      const lessonId = (
        await pgCtx.appConn.pool.query<{ id: string }>(
          `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
           VALUES ($1, $2, $3, $4) RETURNING id`,
          [gId, d, `${d}T08:00:00+05:00`, `${d}T09:30:00+05:00`],
        )
      ).rows[0]!.id;

      // Dedicated client isolated from fixture setup
      const { client: opClient, pid: opPid } = await openClient();
      try {
        await opClient.query('BEGIN');

        const preLocks = await pgCtx.adminPool.query<{ classid: number }>(
          `SELECT DISTINCT classid
             FROM pg_locks
            WHERE pid = $1 AND locktype = 'advisory' AND granted = true`,
          [opPid],
        );
        expect(preLocks.rows).toEqual([]);

        await opClient.query(`UPDATE lessons SET status = 'COMPLETED' WHERE id = $1`, [lessonId]);

        const postLocks = await pgCtx.adminPool.query<{ classid: number }>(
          `SELECT DISTINCT classid
             FROM pg_locks
            WHERE pid = $1 AND locktype = 'advisory' AND granted = true`,
          [opPid],
        );
        const heldClassIds = postLocks.rows.map((r) => r.classid);
        expect(heldClassIds).not.toContain(1003);
        expect(heldClassIds).not.toContain(1001);
        expect(heldClassIds).not.toContain(1002);

        await opClient.query('COMMIT');

        const check = await pgCtx.appConn.pool.query<{ status: string }>(
          `SELECT status::text FROM lessons WHERE id = $1`,
          [lessonId],
        );
        expect(check.rows[0]?.status).toBe('COMPLETED');
      } finally {
        await opClient.end();
      }
    }
  });

  it('Hardening Task D: PATCH /api/groups/:id vs POST /api/groups/:id/lessons/generate serializes on 1003 and uses fresh committed schedule', async () => {
    const baACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);

    const openClient = async (): Promise<{ client: pg.Client; pid: number }> => {
      const client = new pg.Client({
        connectionString: pgCtx.appDatabaseUrl,
        options: '-c timezone=Asia/Tashkent',
      });
      await client.connect();
      const pidRes = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      return { client, pid: pidRes.rows[0]!.pid };
    };

    const waitForWaiterCount = async (
      classid: number,
      expectedCount: number,
      timeoutMs = 4000,
    ): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const res = await pgCtx.adminPool.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt
             FROM pg_locks
            WHERE locktype = 'advisory'
              AND classid = $1
              AND NOT granted`,
          [classid],
        );
        if (Number(res.rows[0]?.cnt ?? 0) >= expectedCount) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      const diag = await pgCtx.adminPool.query(
        `SELECT pid, locktype, classid, objid, granted, mode FROM pg_locks WHERE locktype = 'advisory' AND classid = $1`,
        [classid],
      );
      throw new Error(
        `Timed out waiting for ${expectedCount} waiters on classid=${classid}. Advisory locks: ${JSON.stringify(diag.rows)}`,
      );
    };

    const localSubjRes = await app.inject({
      method: 'POST',
      url: '/api/subjects',
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { name: 'Hardening D Subject' },
    });
    expect(localSubjRes.statusCode).toBe(201);
    const localSubjectAId = localSubjRes.json().subject.id as string;

    const createGroupInA = async (name: string): Promise<string> => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/groups',
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: {
          subjectId: localSubjectAId,
          name,
          scheduleDays: 'ODD',
          startTime: '08:00',
          endTime: '10:00',
        },
      });
      expect(res.statusCode).toBe(201);
      return res.json().group.id as string;
    };

    // --- D.1: Both routes race concurrently behind 1003(G) barrier ---
    {
      const gId = await createGroupInA('Hardening D Race G');
      const fromDate = tashkentDateOffset(52);
      const toDate = tashkentDateOffset(60);

      const { client: blocker } = await openClient();
      try {
        await blocker.query('BEGIN');
        await blocker.query(`SELECT pg_advisory_xact_lock(1003, hashtext($1::text))`, [gId]);

        const patchPromise = app.inject({
          method: 'PATCH',
          url: `/api/groups/${gId}`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { startTime: '11:00', endTime: '12:30' },
        });
        const genPromise = app.inject({
          method: 'POST',
          url: `/api/groups/${gId}/lessons/generate`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { fromDate, toDate },
        });

        await waitForWaiterCount(1003, 2);
        await blocker.query('ROLLBACK');

        const [patchRes, genRes] = await Promise.all([patchPromise, genPromise]);
        expect(patchRes.statusCode).toBe(200);
        expect(genRes.statusCode).toBe(201);
        expect(genRes.json().items.length).toBeGreaterThanOrEqual(3);

        const groupRow = await pgCtx.appConn.pool.query<{ start_time: string; end_time: string }>(
          `SELECT start_time::text, end_time::text FROM groups WHERE id = $1`,
          [gId],
        );
        expect(groupRow.rows[0]).toEqual({ start_time: '11:00:00', end_time: '12:30:00' });

        const lessonRows = await pgCtx.appConn.pool.query<{
          lesson_date: string;
          start_hhmm: string;
          end_hhmm: string;
        }>(
          `SELECT lesson_date::text,
                  to_char(scheduled_start_at AT TIME ZONE 'Asia/Tashkent', 'HH24:MI') AS start_hhmm,
                  to_char(scheduled_end_at AT TIME ZONE 'Asia/Tashkent', 'HH24:MI') AS end_hhmm
             FROM lessons
            WHERE group_id = $1
            ORDER BY lesson_date ASC`,
          [gId],
        );
        expect(lessonRows.rows.length).toBe(genRes.json().items.length);
        // No duplicate dates and every lesson matches final 11:00-12:30 schedule
        const uniqueDates = new Set(lessonRows.rows.map((r) => r.lesson_date));
        expect(uniqueDates.size).toBe(lessonRows.rows.length);
        expect(
          lessonRows.rows.every((r) => r.start_hhmm === '11:00' && r.end_hhmm === '12:30'),
        ).toBe(true);
      } finally {
        await blocker.end();
      }
    }

    // --- D.2: Deterministic proof that /generate re-reads fresh committed schedule after unblocking on 1003 ---
    {
      const gId = await createGroupInA('Hardening D FreshRead G');
      const fromDate = tashkentDateOffset(62);
      const toDate = tashkentDateOffset(70);

      const { client: updater } = await openClient();
      try {
        // updater holds 1003(G) and updates group schedule to 14:00-15:30 before committing
        await updater.query('BEGIN');
        await updater.query(`SELECT pg_advisory_xact_lock(1003, hashtext($1::text))`, [gId]);
        await updater.query(
          `UPDATE groups SET start_time = '14:00', end_time = '15:30', updated_at = now() WHERE id = $1`,
          [gId],
        );

        // /generate reads stale 08:00-10:00 pre-tx, then blocks on 1003(G)
        const genPromise = app.inject({
          method: 'POST',
          url: `/api/groups/${gId}/lessons/generate`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { fromDate, toDate },
        });

        await waitForWaiterCount(1003, 1);
        await updater.query('COMMIT');

        const genRes = await genPromise;
        expect(genRes.statusCode).toBe(201);
        const created = genRes.json().items as Array<{ id: string }>;
        expect(created.length).toBeGreaterThanOrEqual(3);

        const lessonRows = await pgCtx.appConn.pool.query<{
          start_hhmm: string;
          end_hhmm: string;
        }>(
          `SELECT to_char(scheduled_start_at AT TIME ZONE 'Asia/Tashkent', 'HH24:MI') AS start_hhmm,
                  to_char(scheduled_end_at AT TIME ZONE 'Asia/Tashkent', 'HH24:MI') AS end_hhmm
             FROM lessons
            WHERE group_id = $1`,
          [gId],
        );
        expect(lessonRows.rows.length).toBe(created.length);
        expect(
          lessonRows.rows.every((r) => r.start_hhmm === '14:00' && r.end_hhmm === '15:30'),
        ).toBe(true);
      } finally {
        await updater.end();
      }
    }
  });

  it('Hardening Task E: validates Group PATCH empty body and Lesson PATCH RESCHEDULED replacement & 23514 handling atomically', async () => {
    const baACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);

    const subjRes = await app.inject({
      method: 'POST',
      url: '/api/subjects',
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { name: 'Hardening E Subject' },
    });
    expect(subjRes.statusCode).toBe(201);
    const localSubjId = subjRes.json().subject.id as string;

    const gRes = await app.inject({
      method: 'POST',
      url: '/api/groups',
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {
        subjectId: localSubjId,
        name: 'Hardening E Group',
        scheduleDays: 'ODD',
        startTime: '09:00',
        endTime: '10:30',
      },
    });
    expect(gRes.statusCode).toBe(201);
    const gId = gRes.json().group.id as string;

    // 1. Empty PATCH {} on group is rejected with 400 VALIDATION_ERROR
    const emptyGroupPatch = await app.inject({
      method: 'PATCH',
      url: `/api/groups/${gId}`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {},
    });
    expect(emptyGroupPatch.statusCode).toBe(400);
    expect(emptyGroupPatch.json().error).toBe('VALIDATION_ERROR');
    expect(emptyGroupPatch.json().details).toBeDefined();

    // 2. Partial name-only PATCH succeeds and leaves schedule untouched
    const nameOnlyPatch = await app.inject({
      method: 'PATCH',
      url: `/api/groups/${gId}`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { name: 'Hardening E Group Renamed' },
    });
    expect(nameOnlyPatch.statusCode).toBe(200);
    expect(nameOnlyPatch.json().group.name).toBe('Hardening E Group Renamed');
    expect(nameOnlyPatch.json().group.startTime).toBe('09:00:00');
    expect(nameOnlyPatch.json().group.endTime).toBe('10:30:00');

    // Create a lesson for Lesson PATCH validation tests
    const d1 = tashkentDateOffset(72);
    const d2 = tashkentDateOffset(74);
    const lessonId = (
      await pgCtx.appConn.pool.query<{ id: string }>(
        `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [gId, d1, `${d1}T09:00:00+05:00`, `${d1}T10:30:00+05:00`],
      )
    ).rows[0]!.id;

    // 3. RESCHEDULED without replacement -> 400 VALIDATION_ERROR, lesson stays SCHEDULED
    const missingRepRes = await app.inject({
      method: 'PATCH',
      url: `/api/lessons/${lessonId}`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { status: 'RESCHEDULED' },
    });
    expect(missingRepRes.statusCode).toBe(400);
    expect(missingRepRes.json().error).toBe('VALIDATION_ERROR');

    // 4. Non-RESCHEDULED with replacement -> 400 VALIDATION_ERROR
    const extraRepRes = await app.inject({
      method: 'PATCH',
      url: `/api/lessons/${lessonId}`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {
        status: 'CANCELLED',
        replacement: {
          lessonDate: d2,
          scheduledStartAt: `${d2}T09:00:00+05:00`,
          scheduledEndAt: `${d2}T10:30:00+05:00`,
        },
      },
    });
    expect(extraRepRes.statusCode).toBe(400);
    expect(extraRepRes.json().error).toBe('VALIDATION_ERROR');

    // 5. RESCHEDULED with inverted replacement timestamps (PostgreSQL 23514) -> 400 INVALID_REPLACEMENT_TIME,
    //    no raw PG error text exposed, and original lesson rolls back atomically to SCHEDULED
    const badTimeRepRes = await app.inject({
      method: 'PATCH',
      url: `/api/lessons/${lessonId}`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {
        status: 'RESCHEDULED',
        replacement: {
          lessonDate: d2,
          scheduledStartAt: `${d2}T11:00:00+05:00`,
          scheduledEndAt: `${d2}T09:00:00+05:00`,
        },
      },
    });
    expect(badTimeRepRes.statusCode).toBe(400);
    expect(badTimeRepRes.json().error).toBe('INVALID_REPLACEMENT_TIME');
    expect(String(badTimeRepRes.json().message)).not.toMatch(/lessons_time_order_check|constraint/i);

    const statusAfterRollback = await pgCtx.appConn.pool.query<{ status: string }>(
      `SELECT status::text FROM lessons WHERE id = $1`,
      [lessonId],
    );
    expect(statusAfterRollback.rows[0]?.status).toBe('SCHEDULED');

    // 6. Valid RESCHEDULED + replacement -> 200, atomic status update + replacement + audit log
    const validResched = await app.inject({
      method: 'PATCH',
      url: `/api/lessons/${lessonId}`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {
        status: 'RESCHEDULED',
        replacement: {
          lessonDate: d2,
          scheduledStartAt: `${d2}T11:00:00+05:00`,
          scheduledEndAt: `${d2}T12:30:00+05:00`,
        },
      },
    });
    expect(validResched.statusCode).toBe(200);
    expect(validResched.json().lesson.status).toBe('RESCHEDULED');
    expect(validResched.json().replacementLesson.rescheduledFromLessonId).toBe(lessonId);

    // 7. Re-patching a finalized RESCHEDULED lesson -> 409 LESSON_LOCKED_OR_FINAL without raw PG message
    const finalizedRes = await app.inject({
      method: 'PATCH',
      url: `/api/lessons/${lessonId}`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { status: 'CANCELLED' },
    });
    expect(finalizedRes.statusCode).toBe(409);
    expect(finalizedRes.json().error).toBe('LESSON_LOCKED_OR_FINAL');
    expect(String(finalizedRes.json().message)).not.toMatch(/Lesson status RESCHEDULED is final/i);
  });

  it('Migration 0011: enforces exact scheduled_end_at + 24 hours lesson lock deadline (before, at, after, same-date differentiation, and preserved invariants)', async () => {
    const baACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);

    const subjRes = await app.inject({
      method: 'POST',
      url: '/api/subjects',
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { name: 'Migration 0011 Deadline Subject' },
    });
    expect(subjRes.statusCode).toBe(201);
    const localSubjId = subjRes.json().subject.id as string;

    const createGroupInA = async (name: string): Promise<string> => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/groups',
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: {
          subjectId: localSubjId,
          name,
          scheduleDays: 'ODD',
          startTime: '09:00',
          endTime: '10:30',
        },
      });
      expect(res.statusCode).toBe(201);
      return res.json().group.id as string;
    };

    const g1Id = await createGroupInA('M0011 Deadline G1');
    const g2Id = await createGroupInA('M0011 Deadline G2');

    // Helper: opens a client and begins a transaction whose frozen now() is guaranteed
    // to be strictly inside the Tashkent calendar day for all tested offsets (never landing
    // on an exact 00:00:00.000 boundary where start_at < end_at on the same date would be impossible).
    const openClient = async (): Promise<pg.Client> => {
      const client = new pg.Client({
        connectionString: pgCtx.appDatabaseUrl,
        options: '-c timezone=Asia/Tashkent',
      });
      await client.connect();
      return client;
    };

    const beginSafeTx = async (client: pg.Client, endOffsetSql: string): Promise<void> => {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        await client.query('BEGIN');
        const check = await client.query<{ ok: boolean }>(
          `WITH c AS (
             SELECT (now() + $1::interval) AS end_at
           ),
           bounds AS (
             SELECT
               end_at,
               (date_trunc('day', end_at AT TIME ZONE 'Asia/Tashkent') AT TIME ZONE 'Asia/Tashkent') AS day_start,
               ((date_trunc('day', end_at AT TIME ZONE 'Asia/Tashkent') + INTERVAL '1 day') AT TIME ZONE 'Asia/Tashkent') AS next_day_start
             FROM c
           )
           SELECT (end_at >= day_start + INTERVAL '10 milliseconds'
                   AND end_at <= next_day_start - INTERVAL '10 milliseconds') AS ok
             FROM bounds`,
          [endOffsetSql],
        );
        if (check.rows[0]?.ok) return;
        await client.query('ROLLBACK');
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`Could not obtain midnight-safe transaction timestamp for offset ${endOffsetSql}`);
    };

    // 1. Before deadline (now() = scheduled_end_at + 24h - 1s): PERMITTED
    {
      const client = await openClient();
      try {
        await beginSafeTx(client, '-23 hours -59 minutes -59 seconds');
        const ins = await client.query<{ id: string }>(
          `WITH bounds AS (
             SELECT (now() - INTERVAL '23 hours 59 minutes 59 seconds') AS end_at
           ),
           safe_bounds AS (
             SELECT
               (end_at AT TIME ZONE 'Asia/Tashkent')::date AS ldate,
               GREATEST(
                 (date_trunc('day', end_at AT TIME ZONE 'Asia/Tashkent') AT TIME ZONE 'Asia/Tashkent'),
                 end_at - INTERVAL '1 minute'
               ) AS start_at,
               end_at
             FROM bounds
           )
           INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
           SELECT $1, ldate, start_at, end_at FROM safe_bounds
           RETURNING id`,
          [g1Id],
        );
        const lessonId = ins.rows[0]!.id;

        const upd = await client.query<{ status: string }>(
          `UPDATE lessons SET status = 'COMPLETED' WHERE id = $1 RETURNING status::text`,
          [lessonId],
        );
        expect(upd.rows[0]?.status).toBe('COMPLETED');

        // Preserved invariant: COMPLETED is still terminal even before deadline
        await expect(
          client.query(`UPDATE lessons SET status = 'CANCELLED' WHERE id = $1`, [lessonId]),
        ).rejects.toMatchObject({
          code: '55000',
          message: expect.stringMatching(/Lesson status COMPLETED is final/i),
        });
        await client.query('ROLLBACK');
      } finally {
        await client.end();
      }
    }

    // 2. Exactly at deadline (now() === scheduled_end_at + 24h): REJECTED (55000)
    {
      const client = await openClient();
      try {
        await beginSafeTx(client, '-24 hours');
        const ins = await client.query<{ id: string }>(
          `WITH bounds AS (
             SELECT (now() - INTERVAL '24 hours') AS end_at
           ),
           safe_bounds AS (
             SELECT
               (end_at AT TIME ZONE 'Asia/Tashkent')::date AS ldate,
               GREATEST(
                 (date_trunc('day', end_at AT TIME ZONE 'Asia/Tashkent') AT TIME ZONE 'Asia/Tashkent'),
                 end_at - INTERVAL '1 minute'
               ) AS start_at,
               end_at
             FROM bounds
           )
           INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
           SELECT $1, ldate, start_at, end_at FROM safe_bounds
           RETURNING id`,
          [g1Id],
        );
        const lessonId = ins.rows[0]!.id;

        await expect(
          client.query(`UPDATE lessons SET status = 'COMPLETED' WHERE id = $1`, [lessonId]),
        ).rejects.toMatchObject({
          code: '55000',
          message: expect.stringMatching(/Lesson is locked at scheduled_end_at \+ 24 hours/i),
        });
        await client.query('ROLLBACK');
      } finally {
        await client.end();
      }
    }

    // 3. After deadline (now() = scheduled_end_at + 24h + 1s): REJECTED (55000)
    {
      const client = await openClient();
      try {
        await beginSafeTx(client, '-24 hours -1 second');
        const ins = await client.query<{ id: string }>(
          `WITH bounds AS (
             SELECT (now() - INTERVAL '24 hours 1 second') AS end_at
           ),
           safe_bounds AS (
             SELECT
               (end_at AT TIME ZONE 'Asia/Tashkent')::date AS ldate,
               GREATEST(
                 (date_trunc('day', end_at AT TIME ZONE 'Asia/Tashkent') AT TIME ZONE 'Asia/Tashkent'),
                 end_at - INTERVAL '1 minute'
               ) AS start_at,
               end_at
             FROM bounds
           )
           INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
           SELECT $1, ldate, start_at, end_at FROM safe_bounds
           RETURNING id`,
          [g1Id],
        );
        const lessonId = ins.rows[0]!.id;

        await expect(
          client.query(`UPDATE lessons SET status = 'COMPLETED' WHERE id = $1`, [lessonId]),
        ).rejects.toMatchObject({
          code: '55000',
          message: expect.stringMatching(/Lesson is locked at scheduled_end_at \+ 24 hours/i),
        });
        await client.query('ROLLBACK');
      } finally {
        await client.end();
      }
    }

    // 4. Two lessons on the SAME lesson_date with different scheduled_end_at produce different deadlines
    //    (early lesson is locked while later lesson on the exact same lesson_date remains editable).
    //    beginSafeTx guarantees pivot = now() - 24h is strictly in [day_start + 10ms, next_day_start - 10ms],
    //    so early_start < early_end <= pivot < late_end < next_day_start and late_start < late_end hold 24/7.
    {
      const client = await openClient();
      try {
        await beginSafeTx(client, '-24 hours');
        const pair = await client.query<{
          early_id: string;
          late_id: string;
          early_date: string;
          late_date: string;
          early_end: string;
          late_end: string;
        }>(
          `WITH ctx AS (
             SELECT
               (now() - INTERVAL '24 hours') AS pivot,
               ((now() - INTERVAL '24 hours') AT TIME ZONE 'Asia/Tashkent')::date AS target_date
           ),
           day_bounds AS (
             SELECT
               target_date,
               (target_date::timestamp AT TIME ZONE 'Asia/Tashkent') AS day_start,
               ((target_date + 1)::timestamp AT TIME ZONE 'Asia/Tashkent') AS next_day_start,
               pivot
             FROM ctx
           ),
           ends AS (
             SELECT
               target_date,
               day_start,
               pivot,
               CASE
                 WHEN pivot - day_start > INTERVAL '5 minutes' THEN pivot - INTERVAL '5 minutes'
                 ELSE pivot
               END AS early_end,
               LEAST(next_day_start - INTERVAL '1 millisecond', pivot + INTERVAL '5 minutes') AS late_end
             FROM day_bounds
           ),
           slots AS (
             SELECT
               target_date,
               GREATEST(day_start, early_end - INTERVAL '5 minutes') AS early_start,
               early_end,
               GREATEST(day_start, LEAST(late_end - INTERVAL '1 millisecond', pivot + INTERVAL '1 minute')) AS late_start,
               late_end
             FROM ends
           ),
           ins_early AS (
             INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
             SELECT $1, target_date, early_start, early_end FROM slots
             RETURNING id, lesson_date::text AS ldate, scheduled_end_at::text AS end_at
           ),
           ins_late AS (
             INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
             SELECT $2, target_date, late_start, late_end FROM slots
             RETURNING id, lesson_date::text AS ldate, scheduled_end_at::text AS end_at
           )
           SELECT ins_early.id AS early_id,
                  ins_late.id AS late_id,
                  ins_early.ldate AS early_date,
                  ins_late.ldate AS late_date,
                  ins_early.end_at AS early_end,
                  ins_late.end_at AS late_end
             FROM ins_early, ins_late`,
          [g1Id, g2Id],
        );

        const row = pair.rows[0]!;
        expect(row.early_date).toBe(row.late_date);
        expect(row.early_end).not.toBe(row.late_end);

        // Earlier-ending lesson on same lesson_date is LOCKED
        await client.query('SAVEPOINT sp_early');
        await expect(
          client.query(`UPDATE lessons SET status = 'COMPLETED' WHERE id = $1`, [row.early_id]),
        ).rejects.toMatchObject({
          code: '55000',
          message: expect.stringMatching(/Lesson is locked at scheduled_end_at \+ 24 hours/i),
        });
        await client.query('ROLLBACK TO SAVEPOINT sp_early');

        // Preserved immutability invariants on the editable lesson
        await client.query('SAVEPOINT sp_grp');
        await expect(
          client.query(`UPDATE lessons SET group_id = $1 WHERE id = $2`, [g1Id, row.late_id]),
        ).rejects.toMatchObject({
          code: '55000',
          message: expect.stringMatching(/lessons\.group_id is immutable/i),
        });
        await client.query('ROLLBACK TO SAVEPOINT sp_grp');

        await client.query('SAVEPOINT sp_date');
        await expect(
          client.query(`UPDATE lessons SET lesson_date = lesson_date + 1 WHERE id = $1`, [
            row.late_id,
          ]),
        ).rejects.toMatchObject({
          code: '55000',
          message: expect.stringMatching(/lessons\.lesson_date is immutable/i),
        });
        await client.query('ROLLBACK TO SAVEPOINT sp_date');

        // Later-ending lesson on the exact same lesson_date is EDITABLE
        const lateUpd = await client.query<{ status: string }>(
          `UPDATE lessons SET status = 'COMPLETED' WHERE id = $1 RETURNING status::text`,
          [row.late_id],
        );
        expect(lateUpd.rows[0]?.status).toBe('COMPLETED');

        await client.query('ROLLBACK');
      } finally {
        await client.end();
      }
    }
  });

  it('Migration 0012 (Attendance DB Foundation): enforces boundaries, eligibility, lifecycle, immutability, grants, and concurrency', async () => {
    const baACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);
    const todayStartIso = `${tashkentDateOffset(0)}T00:00:00+05:00`;

    const subjRes = await app.inject({
      method: 'POST',
      url: '/api/subjects',
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { name: 'Migration 0012 Attendance Subject' },
    });
    expect(subjRes.statusCode).toBe(201);
    const localSubjId = subjRes.json().subject.id as string;

    const createGroupInA = async (name: string): Promise<string> => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/groups',
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: {
          subjectId: localSubjId,
          name,
          scheduleDays: 'ODD',
          startTime: '09:00',
          endTime: '10:30',
        },
      });
      expect(res.statusCode).toBe(201);
      return res.json().group.id as string;
    };

    const createTeacherInA = async (suffix: string): Promise<string> => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/users',
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: {
          email: `m0012.t.${suffix}@educore.uz`,
          fullName: `M0012 Teacher ${suffix}`,
          password: randomPassword(),
          role: 'TEACHER',
        },
      });
      expect(res.statusCode).toBe(201);
      return res.json().user.id as string;
    };

    const createStudentInA = async (name: string): Promise<string> => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/students',
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: { fullName: name },
      });
      expect(res.statusCode).toBe(201);
      return res.json().student.id as string;
    };

    const openClient = async (): Promise<{ client: pg.Client; pid: number }> => {
      const client = new pg.Client({
        connectionString: pgCtx.appDatabaseUrl,
        options: '-c timezone=Asia/Tashkent',
      });
      await client.connect();
      const pidRes = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      return { client, pid: pidRes.rows[0]!.pid };
    };

    const waitForAdvisoryLockWait = async (
      blockedPid: number,
      classid: number,
      timeoutMs = 3000,
    ): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const res = await pgCtx.adminPool.query<{ waiting: boolean }>(
          `SELECT EXISTS (
             SELECT 1
               FROM pg_locks
              WHERE pid = $1
                AND locktype = 'advisory'
                AND classid = $2
                AND NOT granted
           ) AS waiting`,
          [blockedPid, classid],
        );
        if (res.rows[0]?.waiting) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      const diag = await pgCtx.adminPool.query(
        `SELECT pid, locktype, classid, objid, granted, mode FROM pg_locks WHERE pid = $1`,
        [blockedPid],
      );
      throw new Error(
        `Timed out waiting for pid ${blockedPid} to block on advisory lock classid=${classid}. Locks: ${JSON.stringify(diag.rows)}`,
      );
    };

    const beginSafeTx = async (client: pg.Client, offsetSql: string): Promise<void> => {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        await client.query('BEGIN');
        const check = await client.query<{ ok: boolean }>(
          `WITH c AS (SELECT (now() + $1::interval) AS t),
           b AS (
             SELECT t,
                    (date_trunc('day', t AT TIME ZONE 'Asia/Tashkent') AT TIME ZONE 'Asia/Tashkent') AS ds,
                    ((date_trunc('day', t AT TIME ZONE 'Asia/Tashkent') + INTERVAL '1 day') AT TIME ZONE 'Asia/Tashkent') AS nds
               FROM c
           )
           SELECT (t >= ds + INTERVAL '2 minutes' AND t <= nds - INTERVAL '2 minutes') AS ok FROM b`,
          [offsetSql],
        );
        if (check.rows[0]?.ok) return;
        await client.query('ROLLBACK');
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`Could not obtain midnight-safe tx for offset ${offsetSql}`);
    };

    const localTeacherId = await createTeacherInA('main');
    const sysAdminId = (
      await pgCtx.appConn.pool.query<{ id: string }>(`SELECT id FROM users WHERE email = $1`, [
        sysAdminEmail,
      ])
    ).rows[0]!.id;

    // --- 1. Exact start & deadline boundaries (before-start, exact-start, before-deadline, exact-deadline, after-deadline) ---
    {
      const gId = await createGroupInA('M0012 Boundaries G');
      const sId = await createStudentInA('M0012 Boundary Student');
      await pgCtx.adminPool.query(`ALTER TABLE group_memberships DISABLE TRIGGER gm_enforce_rules`);
      await pgCtx.adminPool.query(
        `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
         VALUES ($1, $2, $3, $4, now() - INTERVAL '5 days')`,
        [branchAId, sId, gId, localSubjId],
      );
      await pgCtx.adminPool.query(`ALTER TABLE group_memberships ENABLE TRIGGER gm_enforce_rules`);

      // 1a. Before start (now() < scheduled_start_at) -> REJECTED (23514)
      {
        const { client } = await openClient();
        try {
          await beginSafeTx(client, '+10 seconds');
          const lId = (
            await client.query<{ id: string }>(
              `WITH b AS (SELECT (now() + INTERVAL '10 seconds') AS st, (now() + INTERVAL '1 minute') AS en)
               INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
               SELECT $1, (st AT TIME ZONE 'Asia/Tashkent')::date, st, en FROM b RETURNING id`,
              [gId],
            )
          ).rows[0]!.id;

          await expect(
            client.query(
              `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
               VALUES ($1, $2, $3, $4, 'PRESENT', $5)`,
              [lId, gId, branchAId, sId, localTeacherId],
            ),
          ).rejects.toMatchObject({
            code: '23514',
            message: expect.stringMatching(/before lesson start/i),
          });
          await client.query('ROLLBACK');
        } finally {
          await client.end();
        }
      }

      // 1b. Exact start (now() === scheduled_start_at) -> PERMITTED
      {
        const { client } = await openClient();
        try {
          await beginSafeTx(client, '0 seconds');
          const lId = (
            await client.query<{ id: string }>(
              `WITH b AS (SELECT now() AS st, (now() + INTERVAL '1 minute') AS en)
               INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
               SELECT $1, (st AT TIME ZONE 'Asia/Tashkent')::date, st, en FROM b RETURNING id`,
              [gId],
            )
          ).rows[0]!.id;

          const ins = await client.query<{ status: string }>(
            `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
             VALUES ($1, $2, $3, $4, 'PRESENT', $5) RETURNING status::text`,
            [lId, gId, branchAId, sId, localTeacherId],
          );
          expect(ins.rows[0]?.status).toBe('PRESENT');
          await client.query('ROLLBACK');
        } finally {
          await client.end();
        }
      }

      // 1c. Before deadline (now() = scheduled_end_at + 24h - 1s) -> PERMITTED (INSERT + UPDATE)
      {
        const { client } = await openClient();
        try {
          await beginSafeTx(client, '-23 hours -59 minutes -59 seconds');
          const lId = (
            await client.query<{ id: string }>(
              `WITH b AS (
                 SELECT (now() - INTERVAL '23 hours 59 minutes 59 seconds') AS en
               )
               INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
               SELECT $1, (en AT TIME ZONE 'Asia/Tashkent')::date, en - INTERVAL '1 minute', en FROM b RETURNING id`,
              [gId],
            )
          ).rows[0]!.id;

          const attId = (
            await client.query<{ id: string }>(
              `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
               VALUES ($1, $2, $3, $4, 'LATE', $5) RETURNING id`,
              [lId, gId, branchAId, sId, localTeacherId],
            )
          ).rows[0]!.id;

          const upd = await client.query<{ status: string }>(
            `UPDATE attendance SET status = 'EXCUSED', updated_at = now() WHERE id = $1 RETURNING status::text`,
            [attId],
          );
          expect(upd.rows[0]?.status).toBe('EXCUSED');
          await client.query('ROLLBACK');
        } finally {
          await client.end();
        }
      }

      // 1d. Exact deadline (now() === scheduled_end_at + 24h) -> REJECTED (55000)
      {
        const { client } = await openClient();
        try {
          await beginSafeTx(client, '-24 hours');
          const lId = (
            await client.query<{ id: string }>(
              `WITH b AS (SELECT (now() - INTERVAL '24 hours') AS en)
               INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
               SELECT $1, (en AT TIME ZONE 'Asia/Tashkent')::date, en - INTERVAL '1 minute', en FROM b RETURNING id`,
              [gId],
            )
          ).rows[0]!.id;

          await expect(
            client.query(
              `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
               VALUES ($1, $2, $3, $4, 'PRESENT', $5)`,
              [lId, gId, branchAId, sId, localTeacherId],
            ),
          ).rejects.toMatchObject({
            code: '55000',
            message: expect.stringMatching(/Attendance is locked at scheduled_end_at \+ 24 hours/i),
          });
          await client.query('ROLLBACK');
        } finally {
          await client.end();
        }
      }

      // 1e. After deadline (now() = scheduled_end_at + 24h + 1s) -> REJECTED (55000)
      {
        const { client } = await openClient();
        try {
          await beginSafeTx(client, '-24 hours -1 second');
          const lId = (
            await client.query<{ id: string }>(
              `WITH b AS (SELECT (now() - INTERVAL '24 hours 1 second') AS en)
               INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
               SELECT $1, (en AT TIME ZONE 'Asia/Tashkent')::date, en - INTERVAL '1 minute', en FROM b RETURNING id`,
              [gId],
            )
          ).rows[0]!.id;

          await expect(
            client.query(
              `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
               VALUES ($1, $2, $3, $4, 'ABSENT', $5)`,
              [lId, gId, branchAId, sId, localTeacherId],
            ),
          ).rejects.toMatchObject({
            code: '55000',
            message: expect.stringMatching(/Attendance is locked at scheduled_end_at \+ 24 hours/i),
          });
          await client.query('ROLLBACK');
        } finally {
          await client.end();
        }
      }
    }

    // --- 2. Membership overlap eligibility (partial overlap, closed after lesson, non-overlapping) ---
    {
      const gId = await createGroupInA('M0012 Eligibility G');
      const sPartialId = await createStudentInA('M0012 Partial Overlap Student');
      const sClosedAfterId = await createStudentInA('M0012 Closed After Student');
      const sOutsideId = await createStudentInA('M0012 Outside Student');

      const { client } = await openClient();
      try {
        await beginSafeTx(client, '-30 minutes');
        // Lesson: [now() - 1 hour, now() - 30 minutes)
        const lRow = (
          await client.query<{ id: string; st: string; en: string }>(
            `WITH b AS (SELECT (now() - INTERVAL '1 hour') AS st, (now() - INTERVAL '30 minutes') AS en)
             INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
             SELECT $1, (en AT TIME ZONE 'Asia/Tashkent')::date, st, en FROM b
             RETURNING id, scheduled_start_at::text AS st, scheduled_end_at::text AS en`,
            [gId],
          )
        ).rows[0]!;

        // Seed memberships via adminPool (historical timestamps for test setup)
        await pgCtx.adminPool.query(`ALTER TABLE group_memberships DISABLE TRIGGER gm_enforce_rules`);
        // sPartialId: joins mid-lesson [st + 15m, infinity) -> overlaps!
        await pgCtx.adminPool.query(
          `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
           VALUES ($1, $2, $3, $4, $5::timestamptz + INTERVAL '15 minutes')`,
          [branchAId, sPartialId, gId, localSubjId, lRow.st],
        );
        // sClosedAfterId: enrolled before lesson, closed 5m after lesson ended -> overlaps!
        await pgCtx.adminPool.query(
          `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from, effective_to)
           VALUES ($1, $2, $3, $4, $5::timestamptz - INTERVAL '1 day', $6::timestamptz + INTERVAL '5 minutes')`,
          [branchAId, sClosedAfterId, gId, localSubjId, lRow.st, lRow.en],
        );
        // sOutsideId: membership ended at exact lesson start (adjacent [from, st) does NOT overlap [st, en))
        await pgCtx.adminPool.query(
          `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from, effective_to)
           VALUES ($1, $2, $3, $4, $5::timestamptz - INTERVAL '1 day', $5::timestamptz)`,
          [branchAId, sOutsideId, gId, localSubjId, lRow.st],
        );
        await pgCtx.adminPool.query(`ALTER TABLE group_memberships ENABLE TRIGGER gm_enforce_rules`);

        // Both partial-overlap and closed-after-lesson students SUCCEED
        const r1 = await client.query<{ status: string }>(
          `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
           VALUES ($1, $2, $3, $4, 'PRESENT', $5) RETURNING status::text`,
          [lRow.id, gId, branchAId, sPartialId, localTeacherId],
        );
        expect(r1.rows[0]?.status).toBe('PRESENT');

        const r2 = await client.query<{ status: string }>(
          `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
           VALUES ($1, $2, $3, $4, 'LATE', $5) RETURNING status::text`,
          [lRow.id, gId, branchAId, sClosedAfterId, branchAdminAId],
        );
        expect(r2.rows[0]?.status).toBe('LATE');

        // Adjacent non-overlapping student REJECTED (23514)
        await client.query('SAVEPOINT sp_outside');
        await expect(
          client.query(
            `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
             VALUES ($1, $2, $3, $4, 'ABSENT', $5)`,
            [lRow.id, gId, branchAId, sOutsideId, localTeacherId],
          ),
        ).rejects.toMatchObject({
          code: '23514',
          message: expect.stringMatching(/STUDENT_NOT_ENROLLED_FOR_LESSON/i),
        });
        await client.query('ROLLBACK TO SAVEPOINT sp_outside');

        await client.query('ROLLBACK');
      } finally {
        await client.end();
      }
    }

    // --- 3. Duplicate rejection, lifecycle rules (CANCELLED vs RESCHEDULED), immutability, DELETE, integrity ---
    {
      const g1Id = await createGroupInA('M0012 Lifecycle G1');
      const g2Id = await createGroupInA('M0012 Lifecycle G2');
      const sId = await createStudentInA('M0012 Lifecycle Student');

      await pgCtx.appConn.pool.query(
        `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
         VALUES ($1, $2, $3, $4, $5)`,
        [branchAId, sId, g1Id, localSubjId, todayStartIso],
      );

      // Active lesson started 1 minute ago
      const lActiveId = (
        await pgCtx.appConn.pool.query<{ id: string }>(
          `WITH b AS (SELECT (now() - INTERVAL '1 minute') AS st, (now() + INTERVAL '59 minutes') AS en)
           INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
           SELECT $1, (st AT TIME ZONE 'Asia/Tashkent')::date, st, en FROM b RETURNING id`,
          [g1Id],
        )
      ).rows[0]!.id;

      // Cancelled lesson (no attendance)
      const lCancelledId = (
        await pgCtx.appConn.pool.query<{ id: string }>(
          `WITH b AS (SELECT (now() - INTERVAL '2 hours') AS st, (now() - INTERVAL '1 hour') AS en)
           INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
           SELECT $1, (st AT TIME ZONE 'Asia/Tashkent')::date, st, en FROM b RETURNING id`,
          [g1Id],
        )
      ).rows[0]!.id;
      await pgCtx.appConn.pool.query(`UPDATE lessons SET status = 'CANCELLED' WHERE id = $1`, [
        lCancelledId,
      ]);

      // CANCELLED lesson rejects attendance
      await expect(
        pgCtx.appConn.pool.query(
          `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
           VALUES ($1, $2, $3, $4, 'PRESENT', $5)`,
          [lCancelledId, g1Id, branchAId, sId, localTeacherId],
        ),
      ).rejects.toMatchObject({
        code: '23514',
        message: expect.stringMatching(/CANCELLED lesson/i),
      });

      // Branch/group/lesson/marker integrity checks (caught immediately by BEFORE INSERT trigger; FKs provide declarative defense-in-depth)
      await expect(
        pgCtx.appConn.pool.query(
          `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
           VALUES ($1, $2, $3, $4, 'PRESENT', $5)`,
          [lActiveId, g1Id, branchBId, sId, localTeacherId],
        ),
      ).rejects.toMatchObject({
        code: '23514',
        message: expect.stringMatching(/STUDENT_NOT_ENROLLED_FOR_LESSON/i),
      });

      await expect(
        pgCtx.appConn.pool.query(
          `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
           VALUES ($1, $2, $3, $4, 'PRESENT', $5)`,
          [lActiveId, g2Id, branchAId, sId, localTeacherId],
        ),
      ).rejects.toMatchObject({
        code: '23514',
        message: expect.stringMatching(/ATTENDANCE_LESSON_GROUP_MISMATCH/i),
      });

      // SYSTEM_ADMIN and cross-branch TEACHER cannot mark attendance
      await expect(
        pgCtx.appConn.pool.query(
          `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
           VALUES ($1, $2, $3, $4, 'PRESENT', $5)`,
          [lActiveId, g1Id, branchAId, sId, sysAdminId],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      await expect(
        pgCtx.appConn.pool.query(
          `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
           VALUES ($1, $2, $3, $4, 'PRESENT', $5)`,
          [lActiveId, g1Id, branchAId, sId, teacherBId],
        ),
      ).rejects.toMatchObject({
        code: '23514',
        message: expect.stringMatching(/CROSS_BRANCH_ATTENDANCE_MARKER/i),
      });

      // Valid attendance insert succeeds
      const attId = (
        await pgCtx.appConn.pool.query<{ id: string }>(
          `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
           VALUES ($1, $2, $3, $4, 'PRESENT', $5) RETURNING id`,
          [lActiveId, g1Id, branchAId, sId, localTeacherId],
        )
      ).rows[0]!.id;

      // Duplicate (lesson_id, student_id) rejected (23505)
      await expect(
        pgCtx.appConn.pool.query(
          `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
           VALUES ($1, $2, $3, $4, 'LATE', $5)`,
          [lActiveId, g1Id, branchAId, sId, localTeacherId],
        ),
      ).rejects.toMatchObject({ code: '23505', constraint: 'attendance_lesson_student_unique' });

      // Immutable provenance fields cannot be updated (55000)
      await expect(
        pgCtx.appConn.pool.query(`UPDATE attendance SET student_id = $1 WHERE id = $2`, [
          crypto.randomUUID(),
          attId,
        ]),
      ).rejects.toMatchObject({ code: '55000' });

      // DELETE denied for educore_app (42501) and blocked for adminPool by trigger (55000)
      await expect(
        pgCtx.appConn.pool.query(`DELETE FROM attendance WHERE id = $1`, [attId]),
      ).rejects.toMatchObject({ code: '42501' });

      await expect(
        pgCtx.adminPool.query(`DELETE FROM attendance WHERE id = $1`, [attId]),
      ).rejects.toMatchObject({
        code: '55000',
        message: expect.stringMatching(/DELETE is prohibited on attendance/i),
      });

      // Lesson WITH attendance CANNOT transition to CANCELLED (55000)
      await expect(
        pgCtx.appConn.pool.query(`UPDATE lessons SET status = 'CANCELLED' WHERE id = $1`, [
          lActiveId,
        ]),
      ).rejects.toMatchObject({
        code: '55000',
        message: expect.stringMatching(/Cannot cancel a lesson that already has attendance/i),
      });

      // Lesson WITH attendance CAN transition to RESCHEDULED + linked replacement, preserving old attendance
      await pgCtx.appConn.pool.query(`UPDATE lessons SET status = 'RESCHEDULED' WHERE id = $1`, [
        lActiveId,
      ]);
      const repLessonId = (
        await pgCtx.appConn.pool.query<{ id: string }>(
          `WITH b AS (SELECT (now() - INTERVAL '30 seconds') AS st, (now() + INTERVAL '59 minutes') AS en)
           INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at, rescheduled_from_lesson_id)
           SELECT $1, (st AT TIME ZONE 'Asia/Tashkent')::date, st, en, $2 FROM b RETURNING id`,
          [g1Id, lActiveId],
        )
      ).rows[0]!.id;

      // Old attendance remains intact and linked to original RESCHEDULED lesson
      const oldAtt = await pgCtx.appConn.pool.query<{ lesson_id: string; status: string }>(
        `SELECT lesson_id, status::text FROM attendance WHERE id = $1`,
        [attId],
      );
      expect(oldAtt.rows[0]).toEqual({ lesson_id: lActiveId, status: 'PRESENT' });

      // RESCHEDULED lesson rejects updates to existing attendance
      await expect(
        pgCtx.appConn.pool.query(`UPDATE attendance SET status = 'ABSENT' WHERE id = $1`, [attId]),
      ).rejects.toMatchObject({
        code: '23514',
        message: expect.stringMatching(/RESCHEDULED lesson/i),
      });

      // Replacement lesson receives its own independent attendance record
      const repAtt = await pgCtx.appConn.pool.query<{ lesson_id: string; status: string }>(
        `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
         VALUES ($1, $2, $3, $4, 'LATE', $5) RETURNING lesson_id, status::text`,
        [repLessonId, g1Id, branchAId, sId, localTeacherId],
      );
      expect(repAtt.rows[0]).toEqual({ lesson_id: repLessonId, status: 'LATE' });
    }

    // --- 4. Concurrency: Attendance INSERT vs Lesson CANCELLED / RESCHEDULED & GM INSERT (pg_locks on 1003) ---
    {
      const gId = await createGroupInA('M0012 Concurrency G');
      const sId = await createStudentInA('M0012 Concurrency Student');
      await pgCtx.appConn.pool.query(
        `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
         VALUES ($1, $2, $3, $4, $5)`,
        [branchAId, sId, gId, localSubjId, todayStartIso],
      );

      // 4a. Attendance INSERT wins 1003 -> concurrent CANCELLED blocks on 1003, then fails with 55000
      const lRace1Id = (
        await pgCtx.appConn.pool.query<{ id: string }>(
          `WITH b AS (SELECT (now() - INTERVAL '5 minutes') AS st, (now() + INTERVAL '55 minutes') AS en)
           INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
           SELECT $1, (st AT TIME ZONE 'Asia/Tashkent')::date, st, en FROM b RETURNING id`,
          [gId],
        )
      ).rows[0]!.id;

      {
        const { client: t1 } = await openClient();
        const { client: t2, pid: t2Pid } = await openClient();
        try {
          await t1.query('BEGIN');
          await t1.query(
            `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
             VALUES ($1, $2, $3, $4, 'PRESENT', $5)`,
            [lRace1Id, gId, branchAId, sId, localTeacherId],
          );

          await t2.query('BEGIN');
          const cancelPromise = t2.query(`UPDATE lessons SET status = 'CANCELLED' WHERE id = $1`, [
            lRace1Id,
          ]);

          await waitForAdvisoryLockWait(t2Pid, 1003);
          await t1.query('COMMIT');

          await expect(cancelPromise).rejects.toMatchObject({
            code: '55000',
            message: expect.stringMatching(/Cannot cancel a lesson that already has attendance/i),
          });
          await t2.query('ROLLBACK');

          // Post-commit state assertion: lesson remains SCHEDULED and attendance row is persisted
          const st1 = await pgCtx.appConn.pool.query<{ status: string; cnt: string }>(
            `SELECT l.status::text AS status,
                    (SELECT count(*)::text FROM attendance WHERE lesson_id = l.id) AS cnt
               FROM lessons l WHERE l.id = $1`,
            [lRace1Id],
          );
          expect(st1.rows[0]).toEqual({ status: 'SCHEDULED', cnt: '1' });
        } finally {
          await t1.end();
          await t2.end();
        }
      }

      // 4b. CANCELLED wins 1003 -> concurrent Attendance INSERT blocks on 1003, then fails with 23514
      const lRace2Id = (
        await pgCtx.appConn.pool.query<{ id: string }>(
          `WITH b AS (SELECT (now() - INTERVAL '3 hours') AS st, (now() - INTERVAL '2 hours') AS en)
           INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
           SELECT $1, (st AT TIME ZONE 'Asia/Tashkent')::date, st, en FROM b RETURNING id`,
          [gId],
        )
      ).rows[0]!.id;

      {
        const { client: t1 } = await openClient();
        const { client: t2, pid: t2Pid } = await openClient();
        try {
          await t1.query('BEGIN');
          await t1.query(`UPDATE lessons SET status = 'CANCELLED' WHERE id = $1`, [lRace2Id]);

          await t2.query('BEGIN');
          const attPromise = t2.query(
            `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
             VALUES ($1, $2, $3, $4, 'PRESENT', $5)`,
            [lRace2Id, gId, branchAId, sId, localTeacherId],
          );

          await waitForAdvisoryLockWait(t2Pid, 1003);
          await t1.query('COMMIT');

          await expect(attPromise).rejects.toMatchObject({
            code: '23514',
            message: expect.stringMatching(/CANCELLED lesson/i),
          });
          await t2.query('ROLLBACK');

          // Post-commit state assertion: lesson is CANCELLED with zero attendance rows
          const st2 = await pgCtx.appConn.pool.query<{ status: string; cnt: string }>(
            `SELECT l.status::text AS status,
                    (SELECT count(*)::text FROM attendance WHERE lesson_id = l.id) AS cnt
               FROM lessons l WHERE l.id = $1`,
            [lRace2Id],
          );
          expect(st2.rows[0]).toEqual({ status: 'CANCELLED', cnt: '0' });
        } finally {
          await t1.end();
          await t2.end();
        }
      }

      // 4c. RESCHEDULED wins 1003 -> concurrent Attendance INSERT blocks on 1003, then fails with 23514
      const lRace3Id = (
        await pgCtx.appConn.pool.query<{ id: string }>(
          `WITH b AS (SELECT (now() - INTERVAL '4 hours') AS st, (now() - INTERVAL '3 hours') AS en)
           INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
           SELECT $1, (st AT TIME ZONE 'Asia/Tashkent')::date, st, en FROM b RETURNING id`,
          [gId],
        )
      ).rows[0]!.id;

      {
        const { client: t1 } = await openClient();
        const { client: t2, pid: t2Pid } = await openClient();
        try {
          await t1.query('BEGIN');
          await t1.query(`UPDATE lessons SET status = 'RESCHEDULED' WHERE id = $1`, [lRace3Id]);

          await t2.query('BEGIN');
          const attPromise = t2.query(
            `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
             VALUES ($1, $2, $3, $4, 'PRESENT', $5)`,
            [lRace3Id, gId, branchAId, sId, localTeacherId],
          );

          await waitForAdvisoryLockWait(t2Pid, 1003);
          await t1.query('COMMIT');

          await expect(attPromise).rejects.toMatchObject({
            code: '23514',
            message: expect.stringMatching(/RESCHEDULED lesson/i),
          });
          await t2.query('ROLLBACK');

          // Post-commit state assertion: lesson is RESCHEDULED with zero attendance rows
          const st3 = await pgCtx.appConn.pool.query<{ status: string; cnt: string }>(
            `SELECT l.status::text AS status,
                    (SELECT count(*)::text FROM attendance WHERE lesson_id = l.id) AS cnt
               FROM lessons l WHERE l.id = $1`,
            [lRace3Id],
          );
          expect(st3.rows[0]).toEqual({ status: 'RESCHEDULED', cnt: '0' });
        } finally {
          await t1.end();
          await t2.end();
        }
      }

      // 4c-reverse (Test C): Attendance INSERT wins 1003 -> RESCHEDULED waits on 1003, then succeeds preserving attendance
      const lRaceReschedId = (
        await pgCtx.appConn.pool.query<{ id: string }>(
          `WITH b AS (SELECT (now() - INTERVAL '5 hours') AS st, (now() - INTERVAL '4 hours') AS en)
           INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
           SELECT $1, (st AT TIME ZONE 'Asia/Tashkent')::date, st, en FROM b RETURNING id`,
          [gId],
        )
      ).rows[0]!.id;

      {
        const { client: t1 } = await openClient();
        const { client: t2, pid: t2Pid } = await openClient();
        try {
          await t1.query('BEGIN');
          const attId = (
            await t1.query<{ id: string }>(
              `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
               VALUES ($1, $2, $3, $4, 'PRESENT', $5) RETURNING id`,
              [lRaceReschedId, gId, branchAId, sId, localTeacherId],
            )
          ).rows[0]!.id;

          await t2.query('BEGIN');
          const reschedPromise = t2.query(
            `UPDATE lessons SET status = 'RESCHEDULED' WHERE id = $1`,
            [lRaceReschedId],
          );

          await waitForAdvisoryLockWait(t2Pid, 1003);
          await t1.query('COMMIT');

          await reschedPromise;
          await t2.query('COMMIT');

          const stResched = await pgCtx.appConn.pool.query<{
            lesson_status: string;
            att_lesson_id: string;
            att_status: string;
          }>(
            `SELECT l.status::text AS lesson_status,
                    a.lesson_id AS att_lesson_id,
                    a.status::text AS att_status
               FROM lessons l
               JOIN attendance a ON a.lesson_id = l.id
              WHERE l.id = $1 AND a.id = $2`,
            [lRaceReschedId, attId],
          );
          expect(stResched.rows[0]).toEqual({
            lesson_status: 'RESCHEDULED',
            att_lesson_id: lRaceReschedId,
            att_status: 'PRESENT',
          });
        } finally {
          await t1.end();
          await t2.end();
        }
      }

      // Helper for row-lock wait verification in pg_locks
      const waitForRowLockWait = async (blockedPid: number, timeoutMs = 3000): Promise<void> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const res = await pgCtx.adminPool.query<{ waiting: boolean }>(
            `SELECT EXISTS (
               SELECT 1
                 FROM pg_locks
                WHERE pid = $1
                  AND NOT granted
                  AND locktype IN ('tuple', 'transactionid')
             ) AS waiting`,
            [blockedPid],
          );
          if (res.rows[0]?.waiting) return;
          await new Promise((r) => setTimeout(r, 15));
        }
        const diag = await pgCtx.adminPool.query(
          `SELECT pid, locktype, classid, granted, mode FROM pg_locks WHERE pid = $1`,
          [blockedPid],
        );
        throw new Error(
          `Timed out waiting for pid ${blockedPid} to block on row lock. Locks: ${JSON.stringify(diag.rows)}`,
        );
      };

      // 4e (Test A): Membership close at exact lesson.scheduled_start_at vs Attendance INSERT (FOR SHARE + EvalPlanQual)
      {
        const gCloseAId = await createGroupInA('M0012 Close Race G-A');
        const sCloseRaceId = await createStudentInA('M0012 Close Race Student A');
        const memId = (
          await pgCtx.appConn.pool.query<{ id: string }>(
            `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
             VALUES ($1, $2, $3, $4, $5) RETURNING id`,
            [branchAId, sCloseRaceId, gCloseAId, localSubjId, todayStartIso],
          )
        ).rows[0]!.id;

        const { client: t1 } = await openClient();
        const { client: t2, pid: t2Pid } = await openClient();
        try {
          // Tx1 starts slightly before lesson start so closing effective_to = lesson.scheduled_start_at is valid
          await t1.query('BEGIN');
          const startRow = await t1.query<{ st: string }>(
            `SELECT (now() + INTERVAL '200 milliseconds')::text AS st`,
          );
          const targetStartIso = startRow.rows[0]!.st;

          // Seed lesson starting at targetStartIso (visible to both transactions)
          const lCloseRaceId = (
            await pgCtx.appConn.pool.query<{ id: string }>(
              `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
               VALUES (
                 $1,
                 ($2::timestamptz AT TIME ZONE 'Asia/Tashkent')::date,
                 $2::timestamptz,
                 $2::timestamptz + INTERVAL '10 minutes'
               ) RETURNING id`,
              [gCloseAId, targetStartIso],
            )
          ).rows[0]!.id;

          // Tx1 closes membership at exact lesson.scheduled_start_at and holds row lock open
          await t1.query(
            `UPDATE group_memberships SET effective_to = $1::timestamptz WHERE id = $2`,
            [targetStartIso, memId],
          );

          // Deterministically wait until PostgreSQL clock_timestamp() reaches targetStartIso
          const clockDeadline = Date.now() + 3000;
          while (Date.now() < clockDeadline) {
            const reached = await pgCtx.adminPool.query<{ ok: boolean }>(
              `SELECT (clock_timestamp() >= $1::timestamptz) AS ok`,
              [targetStartIso],
            );
            if (reached.rows[0]?.ok) break;
            await new Promise((r) => setTimeout(r, 15));
          }

          // Tx2 attempts attendance INSERT -> must block on membership row lock (FOR SHARE)
          await t2.query('BEGIN');
          const attPromise = t2.query(
            `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
             VALUES ($1, $2, $3, $4, 'PRESENT', $5)`,
            [lCloseRaceId, gCloseAId, branchAId, sCloseRaceId, localTeacherId],
          );

          await waitForRowLockWait(t2Pid);
          await t1.query('COMMIT');

          // EvalPlanQual re-evaluates overlap against committed [from, targetStart) -> rejects with 23514
          await expect(attPromise).rejects.toMatchObject({
            code: '23514',
            message: expect.stringMatching(/STUDENT_NOT_ENROLLED_FOR_LESSON/i),
          });
          await t2.query('ROLLBACK');

          // Post-commit state: zero attendance rows committed
          const attCount = await pgCtx.appConn.pool.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM attendance WHERE lesson_id = $1`,
            [lCloseRaceId],
          );
          expect(attCount.rows[0]?.cnt).toBe('0');
        } finally {
          await t1.end();
          await t2.end();
        }
      }

      // 4f (Test B): Reverse ordering — Attendance INSERT holds FOR SHARE, Membership close at lesson start blocks
      {
        const gCloseBId = await createGroupInA('M0012 Close Race G-B');
        const sCloseRaceBId = await createStudentInA('M0012 Close Race Student B');
        const memBId = (
          await pgCtx.appConn.pool.query<{ id: string }>(
            `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
             VALUES ($1, $2, $3, $4, $5) RETURNING id`,
            [branchAId, sCloseRaceBId, gCloseBId, localSubjId, todayStartIso],
          )
        ).rows[0]!.id;

        const lRowB = (
          await pgCtx.appConn.pool.query<{ id: string; st: string }>(
            `WITH b AS (SELECT (now() - INTERVAL '6 hours') AS st, (now() - INTERVAL '5 hours') AS en)
             INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at)
             SELECT $1, (st AT TIME ZONE 'Asia/Tashkent')::date, st, en FROM b
             RETURNING id, scheduled_start_at::text AS st`,
            [gCloseBId],
          )
        ).rows[0]!;

        const { client: t1 } = await openClient();
        const { client: t2, pid: t2Pid } = await openClient();
        try {
          // Tx1 inserts attendance (holds 1003(G), 1002(S), and FOR SHARE on group_memberships row)
          await t1.query('BEGIN');
          await t1.query(
            `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
             VALUES ($1, $2, $3, $4, 'PRESENT', $5)`,
            [lRowB.id, gCloseBId, branchAId, sCloseRaceBId, localTeacherId],
          );

          // Tx2 attempts to close membership at lesson.scheduled_start_at -> blocks on FOR SHARE row lock
          await t2.query('BEGIN');
          const closePromise = t2.query(
            `UPDATE group_memberships SET effective_to = $1::timestamptz WHERE id = $2`,
            [lRowB.st, memBId],
          );

          await waitForRowLockWait(t2Pid);
          await t1.query('COMMIT');

          // After Tx1 commits, Tx2 unblocks and fails in enforce_gm_rules() (effective_to < now())
          await expect(closePromise).rejects.toMatchObject({
            code: '23514',
            message: expect.stringMatching(/effective_to cannot be in the past/i),
          });
          await t2.query('ROLLBACK');

          // Post-commit state: attendance is committed and membership remains open
          const finalState = await pgCtx.appConn.pool.query<{
            att_cnt: string;
            effective_to: string | null;
          }>(
            `SELECT (SELECT count(*)::text FROM attendance WHERE lesson_id = $1 AND student_id = $2) AS att_cnt,
                    gm.effective_to::text AS effective_to
               FROM group_memberships gm
              WHERE gm.id = $3`,
            [lRowB.id, sCloseRaceBId, memBId],
          );
          expect(finalState.rows[0]).toEqual({ att_cnt: '1', effective_to: null });
        } finally {
          await t1.end();
          await t2.end();
        }
      }

      // 4d. GM INSERT (same group/student) vs Attendance INSERT serializes cleanly on 1003 -> 1002 (no 40P01)
      const sLateJoinId = await createStudentInA('M0012 Late Join Race Student');
      {
        const { client: t1 } = await openClient();
        const { client: t2, pid: t2Pid } = await openClient();
        try {
          await t1.query('BEGIN');
          await t1.query(
            `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
             VALUES ($1, $2, $3, $4, $5)`,
            [branchAId, sLateJoinId, gId, localSubjId, todayStartIso],
          );

          await t2.query('BEGIN');
          const attPromise = t2.query(
            `INSERT INTO attendance (lesson_id, group_id, branch_id, student_id, status, marked_by_user_id)
             VALUES ($1, $2, $3, $4, 'PRESENT', $5) RETURNING id`,
            [lRace1Id, gId, branchAId, sLateJoinId, localTeacherId],
          );

          await waitForAdvisoryLockWait(t2Pid, 1003);
          await t1.query('COMMIT');

          const res = await attPromise;
          expect(res.rowCount).toBe(1);
          await t2.query('COMMIT');
        } finally {
          await t1.end();
          await t2.end();
        }
      }
    }
  });
});
