import crypto from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { createFirstSystemAdmin } from '../src/cli/create-admin.js';
import { loadEnv, type AppEnv } from '../src/config/env.js';
import type { DbClient } from '../src/db/client.js';
import * as auditService from '../src/modules/audit/audit.service.js';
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

function tashkentDateFor(date: Date): string {
  return new Date(date.getTime() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

describe('EduCore — Attendance Backend API (Real PostgreSQL 16)', () => {
  let pgCtx: PgTestContext;
  let app: FastifyInstance;
  let appEnv: AppEnv;

  const sysAdminEmail = 'sysadmin.att@educore.uz';
  const sysAdminPassword = randomPassword();
  const topManagerEmail = 'top.att@educore.uz';
  const topManagerPassword = randomPassword();
  const branchAdminAEmail = 'ba.a.att@educore.uz';
  const branchAdminAPassword = randomPassword();
  const branchAdminBEmail = 'ba.b.att@educore.uz';
  const branchAdminBPassword = randomPassword();
  const teacherAssignedEmail = 'teacher.assigned.att@educore.uz';
  const teacherAssignedPassword = randomPassword();
  const teacherUnassignedEmail = 'teacher.unassigned.att@educore.uz';
  const teacherUnassignedPassword = randomPassword();
  const teacherExpiredEmail = 'teacher.expired.att@educore.uz';
  const teacherExpiredPassword = randomPassword();
  const teacherBranchBEmail = 'teacher.b.att@educore.uz';
  const teacherBranchBPassword = randomPassword();

  let branchAId = '';
  let branchBId = '';
  let subjectAId = '';
  let teacherAssignedId = '';
  let teacherExpiredId = '';
  let branchAdminAId = '';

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

  async function createStudent(cookie: string, fullName: string): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/students',
      headers: { origin: ALLOWED_ORIGIN, cookie },
      payload: { fullName },
    });
    expect(res.statusCode).toBe(201);
    return res.json().student.id as string;
  }

  async function createGroup(cookie: string, subjectId: string, name: string): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/groups',
      headers: { origin: ALLOWED_ORIGIN, cookie },
      payload: {
        subjectId,
        name,
        scheduleDays: 'ODD',
        startTime: '09:00',
        endTime: '10:30',
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json().group.id as string;
  }

  /**
   * Seeds a group_membership directly with arbitrary historical effective_from/effective_to
   * so tests can deterministically exercise past intervals and exact boundaries.
   */
  async function seedMembership(params: {
    branchId: string;
    studentId: string;
    groupId: string;
    subjectId: string;
    effectiveFrom: Date;
    effectiveTo?: Date | null;
  }): Promise<string> {
    const client = await pgCtx.adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL session_replication_role = 'replica'");
      const res = await client.query<{ id: string }>(
        `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from, effective_to)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id`,
        [
          params.branchId,
          params.studentId,
          params.groupId,
          params.subjectId,
          params.effectiveFrom.toISOString(),
          params.effectiveTo ? params.effectiveTo.toISOString() : null,
        ],
      );
      await client.query('COMMIT');
      return res.rows[0]!.id;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async function seedTeacherAssignment(params: {
    groupId: string;
    teacherId: string;
    effectiveFrom: Date;
    effectiveTo?: Date | null;
  }): Promise<string> {
    const client = await pgCtx.adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL session_replication_role = 'replica'");
      const res = await client.query<{ id: string }>(
        `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from, effective_to)
         VALUES ($1, $2, $3, $4)
         RETURNING id`,
        [
          params.groupId,
          params.teacherId,
          params.effectiveFrom.toISOString(),
          params.effectiveTo ? params.effectiveTo.toISOString() : null,
        ],
      );
      await client.query('COMMIT');
      return res.rows[0]!.id;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async function seedLesson(params: {
    groupId: string;
    scheduledStartAt: Date;
    scheduledEndAt: Date;
    status?: 'SCHEDULED' | 'COMPLETED' | 'CANCELLED' | 'RESCHEDULED';
  }): Promise<string> {
    const lessonDate = tashkentDateFor(params.scheduledStartAt);
    const res = await pgCtx.adminPool.query<{ id: string }>(
      `INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at, status)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [
        params.groupId,
        lessonDate,
        params.scheduledStartAt.toISOString(),
        params.scheduledEndAt.toISOString(),
        params.status ?? 'SCHEDULED',
      ],
    );
    return res.rows[0]!.id;
  }

  beforeAll(async () => {
    pgCtx = await startPgTestContext();
    appEnv = loadEnv({
      NODE_ENV: 'test',
      DATABASE_URL: pgCtx.appDatabaseUrl,
      ADMIN_DATABASE_URL: pgCtx.adminDatabaseUrl,
      ALLOWED_ORIGINS: ALLOWED_ORIGIN,
      COOKIE_SECURE: 'false',
      LOGIN_RATE_LIMIT_IP_MAX: '500',
      LOGIN_RATE_LIMIT_EMAIL_MAX: '200',
      LOGIN_RATE_LIMIT_WINDOW_MS: '60000',
    });

    app = await buildApp({ db: pgCtx.appConn.db, env: appEnv, logger: false });

    await createFirstSystemAdmin(pgCtx.appConn.db, {
      email: sysAdminEmail,
      fullName: 'Attendance SysAdmin',
      password: sysAdminPassword,
    });

    const sysCookie = await loginAs(sysAdminEmail, sysAdminPassword);

    const bA = await app.inject({
      method: 'POST',
      url: '/api/branches',
      headers: { origin: ALLOWED_ORIGIN, cookie: sysCookie },
      payload: { name: 'Chilonzor Attendance' },
    });
    branchAId = bA.json().branch.id;

    const bB = await app.inject({
      method: 'POST',
      url: '/api/branches',
      headers: { origin: ALLOWED_ORIGIN, cookie: sysCookie },
      payload: { name: 'Yunusobod Attendance' },
    });
    branchBId = bB.json().branch.id;

    // Create users across all roles
    await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { origin: ALLOWED_ORIGIN, cookie: sysCookie },
      payload: {
        email: topManagerEmail,
        fullName: 'Top Manager Att',
        password: topManagerPassword,
        role: 'TOP_MANAGER',
        branchId: null,
      },
    });

    const baARes = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { origin: ALLOWED_ORIGIN, cookie: sysCookie },
      payload: {
        email: branchAdminAEmail,
        fullName: 'Branch Admin A',
        password: branchAdminAPassword,
        role: 'BRANCH_ADMIN',
        branchId: branchAId,
      },
    });
    branchAdminAId = baARes.json().user.id;

    await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { origin: ALLOWED_ORIGIN, cookie: sysCookie },
      payload: {
        email: branchAdminBEmail,
        fullName: 'Branch Admin B',
        password: branchAdminBPassword,
        role: 'BRANCH_ADMIN',
        branchId: branchBId,
      },
    });

    const tAssignedRes = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { origin: ALLOWED_ORIGIN, cookie: sysCookie },
      payload: {
        email: teacherAssignedEmail,
        fullName: 'Teacher Assigned',
        password: teacherAssignedPassword,
        role: 'TEACHER',
        branchId: branchAId,
      },
    });
    teacherAssignedId = tAssignedRes.json().user.id;

    await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { origin: ALLOWED_ORIGIN, cookie: sysCookie },
      payload: {
        email: teacherUnassignedEmail,
        fullName: 'Teacher Unassigned',
        password: teacherUnassignedPassword,
        role: 'TEACHER',
        branchId: branchAId,
      },
    });

    const tExpiredRes = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { origin: ALLOWED_ORIGIN, cookie: sysCookie },
      payload: {
        email: teacherExpiredEmail,
        fullName: 'Teacher Expired',
        password: teacherExpiredPassword,
        role: 'TEACHER',
        branchId: branchAId,
      },
    });
    teacherExpiredId = tExpiredRes.json().user.id;

    await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { origin: ALLOWED_ORIGIN, cookie: sysCookie },
      payload: {
        email: teacherBranchBEmail,
        fullName: 'Teacher Branch B',
        password: teacherBranchBPassword,
        role: 'TEACHER',
        branchId: branchBId,
      },
    });

    const subjARes = await app.inject({
      method: 'POST',
      url: '/api/subjects',
      headers: { origin: ALLOWED_ORIGIN, cookie: sysCookie },
      payload: { branchId: branchAId, name: 'Matematika' },
    });
    subjectAId = subjARes.json().subject.id;
  });

  afterAll(async () => {
    await app.close();
    await pgCtx.cleanup();
  });

  it('enforces GET and PUT authorization across all roles, branches, and teacher assignments', async () => {
    const sysCookie = await loginAs(sysAdminEmail, sysAdminPassword);
    const topCookie = await loginAs(topManagerEmail, topManagerPassword);
    const baACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);
    const baBCookie = await loginAs(branchAdminBEmail, branchAdminBPassword);
    const teacherAssignedCookie = await loginAs(teacherAssignedEmail, teacherAssignedPassword);
    const teacherUnassignedCookie = await loginAs(teacherUnassignedEmail, teacherUnassignedPassword);
    const teacherExpiredCookie = await loginAs(teacherExpiredEmail, teacherExpiredPassword);
    const teacherBCookie = await loginAs(teacherBranchBEmail, teacherBranchBPassword);

    const groupId = await createGroup(baACookie, subjectAId, 'Auth Group A');
    const studentId = await createStudent(baACookie, 'Auth Student');

    const now = Date.now();
    const lessonStart = new Date(now - 30 * 60 * 1000);
    const lessonEnd = new Date(now + 60 * 60 * 1000);

    // Expired teacher assignment in the past, then active teacher assignment now
    await seedTeacherAssignment({
      groupId,
      teacherId: teacherExpiredId,
      effectiveFrom: new Date(now - 10 * 24 * 60 * 60 * 1000),
      effectiveTo: new Date(now - 2 * 60 * 60 * 1000),
    });
    await seedTeacherAssignment({
      groupId,
      teacherId: teacherAssignedId,
      effectiveFrom: new Date(now - 2 * 60 * 60 * 1000),
      effectiveTo: null,
    });
    await seedMembership({
      branchId: branchAId,
      studentId,
      groupId,
      subjectId: subjectAId,
      effectiveFrom: new Date(now - 2 * 60 * 60 * 1000),
    });

    const lessonId = await seedLesson({
      groupId,
      scheduledStartAt: lessonStart,
      scheduledEndAt: lessonEnd,
    });

    // Unauthenticated
    const unauthGet = await app.inject({ method: 'GET', url: `/api/lessons/${lessonId}/attendance` });
    expect(unauthGet.statusCode).toBe(401);
    const unauthPut = await app.inject({
      method: 'PUT',
      url: `/api/lessons/${lessonId}/attendance`,
      headers: { origin: ALLOWED_ORIGIN },
      payload: { entries: [{ studentId, status: 'PRESENT' }] },
    });
    expect(unauthPut.statusCode).toBe(401);

    // SYSTEM_ADMIN & TOP_MANAGER: GET succeeds (read-only: isEditable=false), PUT returns 403
    for (const cookie of [sysCookie, topCookie]) {
      const getRes = await app.inject({
        method: 'GET',
        url: `/api/lessons/${lessonId}/attendance`,
        headers: { cookie },
      });
      expect(getRes.statusCode).toBe(200);
      expect(getRes.json().isWindowOpen).toBe(true);
      expect(getRes.json().isEditable).toBe(false);

      const putRes = await app.inject({
        method: 'PUT',
        url: `/api/lessons/${lessonId}/attendance`,
        headers: { origin: ALLOWED_ORIGIN, cookie },
        payload: { entries: [{ studentId, status: 'PRESENT' }] },
      });
      expect(putRes.statusCode).toBe(403);
    }

    // Cross-branch BRANCH_ADMIN, unassigned TEACHER, expired TEACHER, cross-branch TEACHER -> 403 on GET & PUT
    for (const cookie of [baBCookie, teacherUnassignedCookie, teacherExpiredCookie, teacherBCookie]) {
      const getRes = await app.inject({
        method: 'GET',
        url: `/api/lessons/${lessonId}/attendance`,
        headers: { cookie },
      });
      expect(getRes.statusCode).toBe(403);

      const putRes = await app.inject({
        method: 'PUT',
        url: `/api/lessons/${lessonId}/attendance`,
        headers: { origin: ALLOWED_ORIGIN, cookie },
        payload: { entries: [{ studentId, status: 'PRESENT' }] },
      });
      expect(putRes.statusCode).toBe(403);
    }

    // Same-branch BRANCH_ADMIN & actively assigned TEACHER -> GET (isEditable=true) and PUT succeed
    const teacherGet = await app.inject({
      method: 'GET',
      url: `/api/lessons/${lessonId}/attendance`,
      headers: { cookie: teacherAssignedCookie },
    });
    expect(teacherGet.statusCode).toBe(200);
    expect(teacherGet.json().isEditable).toBe(true);

    const teacherPut = await app.inject({
      method: 'PUT',
      url: `/api/lessons/${lessonId}/attendance`,
      headers: { origin: ALLOWED_ORIGIN, cookie: teacherAssignedCookie },
      payload: { entries: [{ studentId, status: 'PRESENT' }] },
    });
    expect(teacherPut.statusCode).toBe(200);
    expect(teacherPut.json().recordedCount).toBe(1);

    const baPut = await app.inject({
      method: 'PUT',
      url: `/api/lessons/${lessonId}/attendance`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { entries: [{ studentId, status: 'LATE' }] },
    });
    expect(baPut.statusCode).toBe(200);
    expect(baPut.json().updatedCount).toBe(1);
    expect(baPut.json().items[0].markedByUserId).toBe(branchAdminAId);

    // Unknown lesson -> 404
    const notFoundRes = await app.inject({
      method: 'GET',
      url: `/api/lessons/${crypto.randomUUID()}/attendance`,
      headers: { cookie: baACookie },
    });
    expect(notFoundRes.statusCode).toBe(404);
  });

  it('determines eligibility from historical membership intervals and computes accurate statistics', async () => {
    const baACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);
    const groupId = await createGroup(baACookie, subjectAId, 'Eligibility Group');

    const sActive = await createStudent(baACookie, 'A1 Active During Lesson');
    const sLeftAfterStart = await createStudent(baACookie, 'A2 Left After Start');
    const sExcused = await createStudent(baACookie, 'A3 Excused Student');
    const sAbsent = await createStudent(baACookie, 'A4 Absent Student');
    const sUnmarked = await createStudent(baACookie, 'A5 Unmarked Student');
    const sLeftAtStart = await createStudent(baACookie, 'Z1 Left At Start');
    const sJoinedAfterEnd = await createStudent(baACookie, 'Z2 Joined After End');

    const now = Date.now();
    const lessonStart = new Date(now - 90 * 60 * 1000);
    const lessonEnd = new Date(now - 30 * 60 * 1000);

    // Eligible: active across full lesson
    for (const sid of [sActive, sExcused, sAbsent, sUnmarked]) {
      await seedMembership({
        branchId: branchAId,
        studentId: sid,
        groupId,
        subjectId: subjectAId,
        effectiveFrom: new Date(lessonStart.getTime() - 60 * 60 * 1000),
      });
    }
    // Eligible: left 15 min AFTER lessonStart (half-open overlap exists)
    await seedMembership({
      branchId: branchAId,
      studentId: sLeftAfterStart,
      groupId,
      subjectId: subjectAId,
      effectiveFrom: new Date(lessonStart.getTime() - 60 * 60 * 1000),
      effectiveTo: new Date(lessonStart.getTime() + 15 * 60 * 1000),
    });
    // Ineligible: left exactly AT lessonStart ([from, lessonStart) does not overlap [lessonStart, lessonEnd))
    await seedMembership({
      branchId: branchAId,
      studentId: sLeftAtStart,
      groupId,
      subjectId: subjectAId,
      effectiveFrom: new Date(lessonStart.getTime() - 60 * 60 * 1000),
      effectiveTo: lessonStart,
    });
    // Ineligible: joined strictly AFTER lessonEnd
    await seedMembership({
      branchId: branchAId,
      studentId: sJoinedAfterEnd,
      groupId,
      subjectId: subjectAId,
      effectiveFrom: new Date(lessonEnd.getTime() + 1000),
    });

    const lessonId = await seedLesson({
      groupId,
      scheduledStartAt: lessonStart,
      scheduledEndAt: lessonEnd,
    });

    // Before marking: zero denominator -> attendancePercentage = null
    const initialGet = await app.inject({
      method: 'GET',
      url: `/api/lessons/${lessonId}/attendance`,
      headers: { cookie: baACookie },
    });
    expect(initialGet.statusCode).toBe(200);
    const initBody = initialGet.json();
    const returnedIds = initBody.items.map((i: { studentId: string }) => i.studentId);
    expect(returnedIds).toEqual([sActive, sLeftAfterStart, sExcused, sAbsent, sUnmarked]);
    expect(returnedIds).not.toContain(sLeftAtStart);
    expect(returnedIds).not.toContain(sJoinedAfterEnd);
    expect(initBody.summary).toEqual({
      totalEligible: 5,
      markedCount: 0,
      unmarkedCount: 5,
      presentCount: 0,
      lateCount: 0,
      absentCount: 0,
      excusedCount: 0,
      attendancePercentage: null,
    });

    // Mark PRESENT, LATE (left after start), EXCUSED, ABSENT; leave sUnmarked unmarked
    const putRes = await app.inject({
      method: 'PUT',
      url: `/api/lessons/${lessonId}/attendance`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {
        entries: [
          { studentId: sActive, status: 'PRESENT' },
          { studentId: sLeftAfterStart, status: 'LATE' },
          { studentId: sExcused, status: 'EXCUSED' },
          { studentId: sAbsent, status: 'ABSENT' },
        ],
      },
    });
    expect(putRes.statusCode).toBe(200);

    // Percentage = (1 PRESENT + 1 LATE) / (1 + 1 + 1 ABSENT) * 100 = 66.67 (EXCUSED & unmarked excluded)
    const afterGet = await app.inject({
      method: 'GET',
      url: `/api/lessons/${lessonId}/attendance`,
      headers: { cookie: baACookie },
    });
    expect(afterGet.statusCode).toBe(200);
    const afterBody = afterGet.json();
    expect(afterBody.summary).toEqual({
      totalEligible: 5,
      markedCount: 4,
      unmarkedCount: 1,
      presentCount: 1,
      lateCount: 1,
      absentCount: 1,
      excusedCount: 1,
      attendancePercentage: 66.67,
    });
    const unmarkedItem = afterBody.items.find(
      (i: { studentId: string }) => i.studentId === sUnmarked,
    );
    expect(unmarkedItem.status).toBeNull();
    expect(unmarkedItem.attendance).toBeNull();

    // Non-enrolled student rejected with 422
    const rejectIneligible = await app.inject({
      method: 'PUT',
      url: `/api/lessons/${lessonId}/attendance`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { entries: [{ studentId: sJoinedAfterEnd, status: 'PRESENT' }] },
    });
    expect(rejectIneligible.statusCode).toBe(422);
    expect(rejectIneligible.json().error).toBe('STUDENT_NOT_ENROLLED_FOR_LESSON');
  });

  it('enforces payload validation, atomic batch rollback, no-op updates, and audit rollback', async () => {
    const baACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);
    const groupId = await createGroup(baACookie, subjectAId, 'Atomicity Group');
    const s1 = await createStudent(baACookie, 'Atomic S1');
    const s2 = await createStudent(baACookie, 'Atomic S2');
    const sNotEnrolled = await createStudent(baACookie, 'Atomic Not Enrolled');

    const now = Date.now();
    await seedMembership({
      branchId: branchAId,
      studentId: s1,
      groupId,
      subjectId: subjectAId,
      effectiveFrom: new Date(now - 2 * 60 * 60 * 1000),
    });
    await seedMembership({
      branchId: branchAId,
      studentId: s2,
      groupId,
      subjectId: subjectAId,
      effectiveFrom: new Date(now - 2 * 60 * 60 * 1000),
    });

    const lessonId = await seedLesson({
      groupId,
      scheduledStartAt: new Date(now - 60 * 60 * 1000),
      scheduledEndAt: new Date(now + 30 * 60 * 1000),
    });

    // Duplicate studentIds -> 400
    const dupRes = await app.inject({
      method: 'PUT',
      url: `/api/lessons/${lessonId}/attendance`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {
        entries: [
          { studentId: s1, status: 'PRESENT' },
          { studentId: s1, status: 'ABSENT' },
        ],
      },
    });
    expect(dupRes.statusCode).toBe(400);

    // Invalid status -> 400
    const badStatusRes = await app.inject({
      method: 'PUT',
      url: `/api/lessons/${lessonId}/attendance`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { entries: [{ studentId: s1, status: 'SKIPPED' }] },
    });
    expect(badStatusRes.statusCode).toBe(400);

    // Atomic batch rollback: s1 is valid, sNotEnrolled is invalid -> 422 and ZERO rows saved
    const partialFailRes = await app.inject({
      method: 'PUT',
      url: `/api/lessons/${lessonId}/attendance`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {
        entries: [
          { studentId: s1, status: 'PRESENT' },
          { studentId: sNotEnrolled, status: 'PRESENT' },
        ],
      },
    });
    expect(partialFailRes.statusCode).toBe(422);

    const rowsAfterRollback = await pgCtx.adminPool.query(
      'SELECT id FROM attendance WHERE lesson_id = $1',
      [lessonId],
    );
    expect(rowsAfterRollback.rowCount).toBe(0);

    // Audit failure rolls back attendance mutation
    const auditSpy = vi
      .spyOn(auditService, 'writeAuditLog')
      .mockRejectedValueOnce(new Error('Simulated audit failure'));
    const auditFailRes = await app.inject({
      method: 'PUT',
      url: `/api/lessons/${lessonId}/attendance`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { entries: [{ studentId: s1, status: 'PRESENT' }] },
    });
    auditSpy.mockRestore();
    expect(auditFailRes.statusCode).toBe(500);

    const rowsAfterAuditFail = await pgCtx.adminPool.query(
      'SELECT id FROM attendance WHERE lesson_id = $1',
      [lessonId],
    );
    expect(rowsAfterAuditFail.rowCount).toBe(0);

    // Successful initial insert for s1 & s2
    const insertRes = await app.inject({
      method: 'PUT',
      url: `/api/lessons/${lessonId}/attendance`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {
        entries: [
          { studentId: s1, status: 'PRESENT' },
          { studentId: s2, status: 'ABSENT' },
        ],
      },
    });
    expect(insertRes.statusCode).toBe(200);
    expect(insertRes.json().recordedCount).toBe(2);
    expect(insertRes.json().updatedCount).toBe(0);
    expect(insertRes.json().unchangedCount).toBe(0);

    const s1RowBeforeNoop = insertRes
      .json()
      .items.find((i: { studentId: string }) => i.studentId === s1);

    // Re-submit s1 unchanged, s2 changed -> s1 is true no-op, s2 updated
    const mixedRes = await app.inject({
      method: 'PUT',
      url: `/api/lessons/${lessonId}/attendance`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {
        entries: [
          { studentId: s1, status: 'PRESENT' },
          { studentId: s2, status: 'LATE' },
        ],
      },
    });
    expect(mixedRes.statusCode).toBe(200);
    expect(mixedRes.json().recordedCount).toBe(0);
    expect(mixedRes.json().updatedCount).toBe(1);
    expect(mixedRes.json().unchangedCount).toBe(1);

    const s1RowAfterNoop = mixedRes
      .json()
      .items.find((i: { studentId: string }) => i.studentId === s1);
    expect(s1RowAfterNoop.updatedAt).toBe(s1RowBeforeNoop.updatedAt);

    // Verify exact audit logs: 2 ATTENDANCE_RECORDED + 1 ATTENDANCE_UPDATED (0 for no-op)
    const auditRows = await pgCtx.adminPool.query<{
      action: string;
      entity_type: string;
      entity_id: string;
      metadata: Record<string, unknown>;
    }>(
      `SELECT action, entity_type, entity_id, metadata
         FROM audit_logs
        WHERE entity_type = 'attendance'
          AND metadata->>'lessonId' = $1
        ORDER BY id ASC`,
      [lessonId],
    );
    expect(auditRows.rowCount).toBe(3);
    expect(auditRows.rows.map((r) => r.action)).toEqual([
      'ATTENDANCE_RECORDED',
      'ATTENDANCE_RECORDED',
      'ATTENDANCE_UPDATED',
    ]);
    expect(auditRows.rows[2]!.metadata).toMatchObject({
      lessonId,
      groupId,
      studentId: s2,
      previousStatus: 'ABSENT',
      nextStatus: 'LATE',
    });
  });

  it('enforces exact attendance time-window boundaries and lesson lifecycle rules', async () => {
    const baACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);
    const groupId = await createGroup(baACookie, subjectAId, 'Window Group');
    const studentId = await createStudent(baACookie, 'Window Student');

    const now = Date.now();
    await seedMembership({
      branchId: branchAId,
      studentId,
      groupId,
      subjectId: subjectAId,
      effectiveFrom: new Date(now - 48 * 60 * 60 * 1000),
    });

    // 1. Future lesson -> 409 ATTENDANCE_WINDOW_NOT_OPEN
    const futureLessonId = await seedLesson({
      groupId,
      scheduledStartAt: new Date(now + 60 * 60 * 1000),
      scheduledEndAt: new Date(now + 2 * 60 * 60 * 1000),
    });
    const futureGet = await app.inject({
      method: 'GET',
      url: `/api/lessons/${futureLessonId}/attendance`,
      headers: { cookie: baACookie },
    });
    expect(futureGet.statusCode).toBe(200);
    expect(futureGet.json().isWindowOpen).toBe(false);
    expect(futureGet.json().isEditable).toBe(false);

    const futurePut = await app.inject({
      method: 'PUT',
      url: `/api/lessons/${futureLessonId}/attendance`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { entries: [{ studentId, status: 'PRESENT' }] },
    });
    expect(futurePut.statusCode).toBe(409);
    expect(futurePut.json().error).toBe('ATTENDANCE_WINDOW_NOT_OPEN');

    // 2. Exact start boundary (scheduled_start_at <= now()) -> accepted
    const startBoundaryLessonId = await seedLesson({
      groupId,
      scheduledStartAt: new Date(now - 100),
      scheduledEndAt: new Date(now + 60 * 60 * 1000),
    });
    const startBoundaryPut = await app.inject({
      method: 'PUT',
      url: `/api/lessons/${startBoundaryLessonId}/attendance`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { entries: [{ studentId, status: 'PRESENT' }] },
    });
    expect(startBoundaryPut.statusCode).toBe(200);

    // 3. Exact lock deadline (scheduled_end_at + 24h <= now()) -> 409 ATTENDANCE_LOCKED
    const lockedLessonId = await seedLesson({
      groupId,
      scheduledStartAt: new Date(now - 25 * 60 * 60 * 1000),
      scheduledEndAt: new Date(now - 24 * 60 * 60 * 1000),
    });
    const lockedGet = await app.inject({
      method: 'GET',
      url: `/api/lessons/${lockedLessonId}/attendance`,
      headers: { cookie: baACookie },
    });
    expect(lockedGet.statusCode).toBe(200);
    expect(lockedGet.json().isWindowOpen).toBe(false);
    expect(lockedGet.json().isEditable).toBe(false);

    const lockedPut = await app.inject({
      method: 'PUT',
      url: `/api/lessons/${lockedLessonId}/attendance`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { entries: [{ studentId, status: 'PRESENT' }] },
    });
    expect(lockedPut.statusCode).toBe(409);
    expect(lockedPut.json().error).toBe('ATTENDANCE_LOCKED');

    // 4. CANCELLED lesson -> 409 LESSON_NOT_ATTENDABLE
    const cancelledLessonId = await seedLesson({
      groupId,
      scheduledStartAt: new Date(now - 3 * 60 * 60 * 1000),
      scheduledEndAt: new Date(now - 2 * 60 * 60 * 1000),
      status: 'CANCELLED',
    });
    const cancelledPut = await app.inject({
      method: 'PUT',
      url: `/api/lessons/${cancelledLessonId}/attendance`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { entries: [{ studentId, status: 'PRESENT' }] },
    });
    expect(cancelledPut.statusCode).toBe(409);
    expect(cancelledPut.json().error).toBe('LESSON_NOT_ATTENDABLE');

    // 5. Lesson with attendance cannot be CANCELLED, may be RESCHEDULED preserving linkage,
    //    and RESCHEDULED lesson rejects new attendance edits
    const cancelWithAtt = await app.inject({
      method: 'PATCH',
      url: `/api/lessons/${startBoundaryLessonId}`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { status: 'CANCELLED' },
    });
    expect(cancelWithAtt.statusCode).toBe(409);

    const repStart = new Date(now + 48 * 60 * 60 * 1000);
    const repEnd = new Date(now + 49 * 60 * 60 * 1000);
    const rescheduleRes = await app.inject({
      method: 'PATCH',
      url: `/api/lessons/${startBoundaryLessonId}`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {
        status: 'RESCHEDULED',
        replacement: {
          lessonDate: tashkentDateFor(repStart),
          scheduledStartAt: repStart.toISOString(),
          scheduledEndAt: repEnd.toISOString(),
        },
      },
    });
    expect(rescheduleRes.statusCode).toBe(200);
    const replacementLessonId = rescheduleRes.json().replacementLesson.id as string;

    // Historical attendance remains linked to the original lesson, NOT moved to replacement
    const origAtt = await pgCtx.adminPool.query<{ lesson_id: string; status: string }>(
      'SELECT lesson_id, status FROM attendance WHERE lesson_id = $1',
      [startBoundaryLessonId],
    );
    expect(origAtt.rowCount).toBe(1);
    expect(origAtt.rows[0]!.lesson_id).toBe(startBoundaryLessonId);
    expect(origAtt.rows[0]!.status).toBe('PRESENT');

    const repAtt = await pgCtx.adminPool.query(
      'SELECT id FROM attendance WHERE lesson_id = $1',
      [replacementLessonId],
    );
    expect(repAtt.rowCount).toBe(0);

    // RESCHEDULED lesson rejects subsequent attendance PUT
    const rescheduledPut = await app.inject({
      method: 'PUT',
      url: `/api/lessons/${startBoundaryLessonId}/attendance`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: { entries: [{ studentId, status: 'ABSENT' }] },
    });
    expect(rescheduledPut.statusCode).toBe(409);
    expect(rescheduledPut.json().error).toBe('LESSON_NOT_ATTENDABLE');
  });

  it('handles concurrent attendance writes safely without duplicates or deadlocks', async () => {
    const baACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);
    const teacherCookie = await loginAs(teacherAssignedEmail, teacherAssignedPassword);
    const groupId = await createGroup(baACookie, subjectAId, 'Concurrent Group');
    const s1 = await createStudent(baACookie, 'Conc S1');
    const s2 = await createStudent(baACookie, 'Conc S2');
    const s3 = await createStudent(baACookie, 'Conc S3');

    const now = Date.now();
    await seedTeacherAssignment({
      groupId,
      teacherId: teacherAssignedId,
      effectiveFrom: new Date(now - 2 * 60 * 60 * 1000),
    });
    for (const sid of [s1, s2, s3]) {
      await seedMembership({
        branchId: branchAId,
        studentId: sid,
        groupId,
        subjectId: subjectAId,
        effectiveFrom: new Date(now - 2 * 60 * 60 * 1000),
      });
    }

    const lessonId = await seedLesson({
      groupId,
      scheduledStartAt: new Date(now - 120 * 60 * 1000),
      scheduledEndAt: new Date(now - 60 * 60 * 1000),
    });

    // Submit overlapping student sets in opposite orders concurrently
    const [r1, r2] = await Promise.all([
      app.inject({
        method: 'PUT',
        url: `/api/lessons/${lessonId}/attendance`,
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: {
          entries: [
            { studentId: s1, status: 'PRESENT' },
            { studentId: s2, status: 'LATE' },
            { studentId: s3, status: 'ABSENT' },
          ],
        },
      }),
      app.inject({
        method: 'PUT',
        url: `/api/lessons/${lessonId}/attendance`,
        headers: { origin: ALLOWED_ORIGIN, cookie: teacherCookie },
        payload: {
          entries: [
            { studentId: s3, status: 'EXCUSED' },
            { studentId: s2, status: 'PRESENT' },
            { studentId: s1, status: 'PRESENT' },
          ],
        },
      }),
    ]);

    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);

    // Exactly 3 rows exist (no duplicates, consistent final state)
    const rows = await pgCtx.adminPool.query<{ student_id: string }>(
      'SELECT student_id FROM attendance WHERE lesson_id = $1',
      [lessonId],
    );
    expect(rows.rowCount).toBe(3);
  });

  it('normalizes uppercase and mixed-case UUIDs canonically for duplicate detection, updates, and lock ordering', async () => {
    const baACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);
    const groupId = await createGroup(baACookie, subjectAId, 'UUID Case Group');
    const s1 = await createStudent(baACookie, 'UUID Student 1');
    const s2 = await createStudent(baACookie, 'UUID Student 2');

    const now = Date.now();
    for (const sid of [s1, s2]) {
      await seedMembership({
        branchId: branchAId,
        studentId: sid,
        groupId,
        subjectId: subjectAId,
        effectiveFrom: new Date(now - 2 * 60 * 60 * 1000),
      });
    }

    const lessonId = await seedLesson({
      groupId,
      scheduledStartAt: new Date(now - 30 * 60 * 1000),
      scheduledEndAt: new Date(now + 60 * 60 * 1000),
    });

    const toMixedCase = (uuid: string): string =>
      uuid
        .split('')
        .map((ch, idx) => (idx % 2 === 0 ? ch.toUpperCase() : ch.toLowerCase()))
        .join('');

    const s1Lower = s1.toLowerCase();
    const s1Upper = s1.toUpperCase();
    const s1Mixed = toMixedCase(s1);
    const s2Upper = s2.toUpperCase();

    // 1. Same UUID supplied twice with different casing -> 400 VALIDATION_ERROR
    const mixedDupRes = await app.inject({
      method: 'PUT',
      url: `/api/lessons/${lessonId}/attendance`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {
        entries: [
          { studentId: s1Lower, status: 'PRESENT' },
          { studentId: s1Upper, status: 'ABSENT' },
        ],
      },
    });
    expect(mixedDupRes.statusCode).toBe(400);
    expect(mixedDupRes.json().error).toBe('VALIDATION_ERROR');

    // 2. Lowercase UUID inserts cleanly
    const insertRes = await app.inject({
      method: 'PUT',
      url: `/api/lessons/${lessonId}/attendance`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {
        entries: [{ studentId: s1Lower, status: 'PRESENT' }],
      },
    });
    expect(insertRes.statusCode).toBe(200);
    expect(insertRes.json().recordedCount).toBe(1);
    const insertedId = insertRes.json().items[0].id as string;

    // 3. Uppercase representation of existing UUID updates the SAME row (no duplicate INSERT)
    const upperUpdateRes = await app.inject({
      method: 'PUT',
      url: `/api/lessons/${lessonId.toUpperCase()}/attendance`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {
        entries: [{ studentId: s1Upper, status: 'LATE' }],
      },
    });
    expect(upperUpdateRes.statusCode).toBe(200);
    expect(upperUpdateRes.json().recordedCount).toBe(0);
    expect(upperUpdateRes.json().updatedCount).toBe(1);
    expect(upperUpdateRes.json().items[0].id).toBe(insertedId);
    expect(upperUpdateRes.json().items[0].studentId).toBe(s1Lower);

    // 4. Mixed-case representation with same status is a true no-op
    const mixedNoopRes = await app.inject({
      method: 'PUT',
      url: `/api/lessons/${lessonId}/attendance`,
      headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
      payload: {
        entries: [{ studentId: s1Mixed, status: 'LATE' }],
      },
    });
    expect(mixedNoopRes.statusCode).toBe(200);
    expect(mixedNoopRes.json().recordedCount).toBe(0);
    expect(mixedNoopRes.json().updatedCount).toBe(0);
    expect(mixedNoopRes.json().unchangedCount).toBe(1);

    // 5. Mixed-case + uppercase concurrent writes resolve deterministically with canonical lock order
    const [c1, c2] = await Promise.all([
      app.inject({
        method: 'PUT',
        url: `/api/lessons/${lessonId}/attendance`,
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: {
          entries: [
            { studentId: s1Mixed, status: 'PRESENT' },
            { studentId: s2Upper, status: 'ABSENT' },
          ],
        },
      }),
      app.inject({
        method: 'PUT',
        url: `/api/lessons/${lessonId}/attendance`,
        headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
        payload: {
          entries: [
            { studentId: s2.toLowerCase(), status: 'EXCUSED' },
            { studentId: s1Upper, status: 'PRESENT' },
          ],
        },
      }),
    ]);
    expect(c1.statusCode).toBe(200);
    expect(c2.statusCode).toBe(200);

    const dbRows = await pgCtx.adminPool.query<{ id: string }>(
      'SELECT id FROM attendance WHERE lesson_id = $1',
      [lessonId],
    );
    expect(dbRows.rowCount).toBe(2);
  });

  it('preserves PostgreSQL microsecond timestamp precision and GET/PUT agreement across exact boundaries', async () => {
    const baACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);
    const now = Date.now();

    // Create isolated (group, student) pairs so exact-boundary lessons around now()
    // never collide on group or student lesson-overlap constraints.
    const createCaseFixtures = async (label: string) => {
      const gId = await createGroup(baACookie, subjectAId, `Microsecond ${label}`);
      const sId = await createStudent(baACookie, `Microsecond Student ${label}`);
      await seedMembership({
        branchId: branchAId,
        studentId: sId,
        groupId: gId,
        subjectId: subjectAId,
        effectiveFrom: new Date(now - 72 * 60 * 60 * 1000),
      });
      return { gId, sId };
    };

    const fBeforeStart = await createCaseFixtures('BeforeStart');
    const fExactStart = await createCaseFixtures('ExactStart');
    const fAfterStart = await createCaseFixtures('AfterStart');
    const fBeforeLock = await createCaseFixtures('BeforeLock');
    const fExactLock = await createCaseFixtures('ExactLock');
    const fAfterLock = await createCaseFixtures('AfterLock');
    const fCompleted = await createCaseFixtures('Completed');

    // Run inside a single PostgreSQL transaction so now() (transaction_timestamp()) is frozen
    // to the exact microsecond for all lesson inserts, GET requests, and PUT (SAVEPOINT) requests.
    await pgCtx.appConn.db.transaction(async (tx) => {
      const pinnedApp = await buildApp({
        db: tx as unknown as DbClient,
        env: appEnv,
        logger: false,
      });

      const insertRelativeLesson = async (
        targetGroupId: string,
        startOffsetSql: string,
        endOffsetSql: string,
        status: 'SCHEDULED' | 'COMPLETED' = 'SCHEDULED',
      ): Promise<string> => {
        const res = await tx.execute<{ id: string }>(sql`
          INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at, status)
          VALUES (
            ${targetGroupId}::uuid,
            ((now() + ${sql.raw(startOffsetSql)}) AT TIME ZONE 'Asia/Tashkent')::date,
            now() + ${sql.raw(startOffsetSql)},
            now() + ${sql.raw(endOffsetSql)},
            ${status}::lesson_status
          )
          RETURNING id
        `);
        return res.rows[0]!.id;
      };

      try {
        // 1. now() is 1 microsecond BEFORE scheduled_start_at (same millisecond)
        const justBeforeStartId = await insertRelativeLesson(
          fBeforeStart.gId,
          "INTERVAL '1 microsecond'",
          "INTERVAL '1 hour'",
        );
        const beforeStartGet = await pinnedApp.inject({
          method: 'GET',
          url: `/api/lessons/${justBeforeStartId}/attendance`,
          headers: { cookie: baACookie },
        });
        expect(beforeStartGet.statusCode).toBe(200);
        expect(beforeStartGet.json().isWindowOpen).toBe(false);
        expect(beforeStartGet.json().isEditable).toBe(false);

        const beforeStartPut = await pinnedApp.inject({
          method: 'PUT',
          url: `/api/lessons/${justBeforeStartId}/attendance`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { entries: [{ studentId: fBeforeStart.sId, status: 'PRESENT' }] },
        });
        expect(beforeStartPut.statusCode).toBe(409);
        expect(beforeStartPut.json().error).toBe('ATTENDANCE_WINDOW_NOT_OPEN');

        // 2. Exact scheduled_start_at == now()
        const exactStartId = await insertRelativeLesson(
          fExactStart.gId,
          "INTERVAL '0 microseconds'",
          "INTERVAL '1 hour'",
        );
        const exactStartGet = await pinnedApp.inject({
          method: 'GET',
          url: `/api/lessons/${exactStartId}/attendance`,
          headers: { cookie: baACookie },
        });
        expect(exactStartGet.statusCode).toBe(200);
        expect(exactStartGet.json().isWindowOpen).toBe(true);
        expect(exactStartGet.json().isEditable).toBe(true);

        const exactStartPut = await pinnedApp.inject({
          method: 'PUT',
          url: `/api/lessons/${exactStartId}/attendance`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { entries: [{ studentId: fExactStart.sId, status: 'PRESENT' }] },
        });
        expect(exactStartPut.statusCode).toBe(200);

        // 3. now() is 1 microsecond AFTER scheduled_start_at (same millisecond)
        const justAfterStartId = await insertRelativeLesson(
          fAfterStart.gId,
          "INTERVAL '-1 microsecond'",
          "INTERVAL '50 minutes'",
        );
        const afterStartGet = await pinnedApp.inject({
          method: 'GET',
          url: `/api/lessons/${justAfterStartId}/attendance`,
          headers: { cookie: baACookie },
        });
        expect(afterStartGet.statusCode).toBe(200);
        expect(afterStartGet.json().isWindowOpen).toBe(true);
        expect(afterStartGet.json().isEditable).toBe(true);

        const afterStartPut = await pinnedApp.inject({
          method: 'PUT',
          url: `/api/lessons/${justAfterStartId}/attendance`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { entries: [{ studentId: fAfterStart.sId, status: 'LATE' }] },
        });
        expect(afterStartPut.statusCode).toBe(200);

        // 4. now() is 1 microsecond BEFORE lock deadline (scheduled_end_at + 24h)
        const justBeforeLockId = await insertRelativeLesson(
          fBeforeLock.gId,
          "INTERVAL '-25 hours'",
          "INTERVAL '-24 hours' + INTERVAL '1 microsecond'",
        );
        const beforeLockGet = await pinnedApp.inject({
          method: 'GET',
          url: `/api/lessons/${justBeforeLockId}/attendance`,
          headers: { cookie: baACookie },
        });
        expect(beforeLockGet.statusCode).toBe(200);
        expect(beforeLockGet.json().isWindowOpen).toBe(true);
        expect(beforeLockGet.json().isEditable).toBe(true);

        const beforeLockPut = await pinnedApp.inject({
          method: 'PUT',
          url: `/api/lessons/${justBeforeLockId}/attendance`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { entries: [{ studentId: fBeforeLock.sId, status: 'PRESENT' }] },
        });
        expect(beforeLockPut.statusCode).toBe(200);

        // 5. Exact lock deadline: now() == scheduled_end_at + 24 hours
        const exactLockId = await insertRelativeLesson(
          fExactLock.gId,
          "INTERVAL '-26 hours'",
          "INTERVAL '-24 hours'",
        );
        const exactLockGet = await pinnedApp.inject({
          method: 'GET',
          url: `/api/lessons/${exactLockId}/attendance`,
          headers: { cookie: baACookie },
        });
        expect(exactLockGet.statusCode).toBe(200);
        expect(exactLockGet.json().isWindowOpen).toBe(false);
        expect(exactLockGet.json().isEditable).toBe(false);

        const exactLockPut = await pinnedApp.inject({
          method: 'PUT',
          url: `/api/lessons/${exactLockId}/attendance`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { entries: [{ studentId: fExactLock.sId, status: 'PRESENT' }] },
        });
        expect(exactLockPut.statusCode).toBe(409);
        expect(exactLockPut.json().error).toBe('ATTENDANCE_LOCKED');

        // 6. now() is 1 microsecond AFTER lock deadline
        const justAfterLockId = await insertRelativeLesson(
          fAfterLock.gId,
          "INTERVAL '-27 hours'",
          "INTERVAL '-24 hours' - INTERVAL '1 microsecond'",
        );
        const afterLockGet = await pinnedApp.inject({
          method: 'GET',
          url: `/api/lessons/${justAfterLockId}/attendance`,
          headers: { cookie: baACookie },
        });
        expect(afterLockGet.statusCode).toBe(200);
        expect(afterLockGet.json().isWindowOpen).toBe(false);
        expect(afterLockGet.json().isEditable).toBe(false);

        const afterLockPut = await pinnedApp.inject({
          method: 'PUT',
          url: `/api/lessons/${justAfterLockId}/attendance`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { entries: [{ studentId: fAfterLock.sId, status: 'PRESENT' }] },
        });
        expect(afterLockPut.statusCode).toBe(409);
        expect(afterLockPut.json().error).toBe('ATTENDANCE_LOCKED');

        // 7. COMPLETED lesson within the allowed window remains open and editable
        const completedOpenId = await insertRelativeLesson(
          fCompleted.gId,
          "INTERVAL '-4 hours'",
          "INTERVAL '-3 hours'",
          'COMPLETED',
        );
        const completedGet = await pinnedApp.inject({
          method: 'GET',
          url: `/api/lessons/${completedOpenId}/attendance`,
          headers: { cookie: baACookie },
        });
        expect(completedGet.statusCode).toBe(200);
        expect(completedGet.json().isWindowOpen).toBe(true);
        expect(completedGet.json().isEditable).toBe(true);

        const completedPut = await pinnedApp.inject({
          method: 'PUT',
          url: `/api/lessons/${completedOpenId}/attendance`,
          headers: { origin: ALLOWED_ORIGIN, cookie: baACookie },
          payload: { entries: [{ studentId: fCompleted.sId, status: 'EXCUSED' }] },
        });
        expect(completedPut.statusCode).toBe(200);
      } finally {
        await pinnedApp.close();
      }
    });
  });
});
