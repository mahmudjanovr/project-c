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
});
