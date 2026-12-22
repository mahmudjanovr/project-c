import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createFirstSystemAdmin } from '../src/cli/create-admin.js';
import { loadEnv } from '../src/config/env.js';
import { startPgTestContext, type PgTestContext } from './helpers/pg-test-env.js';

const ALLOWED_ORIGIN = 'http://localhost:5173';

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  const first = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  if (!first) {
    throw new Error('Missing Set-Cookie header');
  }
  return first.split(';')[0] ?? '';
}

function randomPassword(): string {
  return `P@${crypto.randomBytes(12).toString('hex')}`;
}

describe('EduCore Slice 1 — Foundation, Auth, Branch Scope & Audit Immutability (Real PostgreSQL 16)', () => {
  let pgCtx: PgTestContext;
  let app: FastifyInstance;

  const adminEmail = 'sysadmin@educore.uz';
  const adminPassword = randomPassword();

  let branchAId = '';
  let branchBId = '';

  const topManagerEmail = 'top.manager@educore.uz';
  const topManagerPassword = randomPassword();
  const branchAdminAEmail = 'branch.a@educore.uz';
  const branchAdminAPassword = randomPassword();
  const branchAdminBEmail = 'branch.b@educore.uz';
  const branchAdminBPassword = randomPassword();
  const teacherAEmail = 'teacher.a@educore.uz';
  const teacherAPassword = randomPassword();
  let teacherAId = '';

  beforeAll(async () => {
    pgCtx = await startPgTestContext();
    const env = loadEnv({
      NODE_ENV: 'test',
      DATABASE_URL: pgCtx.appDatabaseUrl,
      ADMIN_DATABASE_URL: pgCtx.adminDatabaseUrl,
      ALLOWED_ORIGINS: ALLOWED_ORIGIN,
      COOKIE_SECURE: 'false',
      LOGIN_RATE_LIMIT_IP_MAX: '6',
      LOGIN_RATE_LIMIT_EMAIL_MAX: '3',
      LOGIN_RATE_LIMIT_WINDOW_MS: '60000',
    });

    app = await buildApp({
      db: pgCtx.appConn.db,
      env,
      logger: false,
    });
  });

  afterAll(async () => {
    await app?.close();
    await pgCtx?.cleanup();
  });

  async function loginAs(
    email: string,
    password: string,
    remoteAddress = '127.0.0.1',
  ): Promise<string> {
    app.loginRateLimiter.clear();
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress,
      headers: { origin: ALLOWED_ORIGIN },
      payload: { email, password },
    });
    expect(res.statusCode).toBe(200);
    return extractCookie(res.headers['set-cookie']);
  }

  it('confirms PostgreSQL 16 server version and Asia/Tashkent timezone', async () => {
    const ver = await pgCtx.appConn.pool.query<{ version: string }>('SELECT version()');
    expect(ver.rows[0]?.version).toContain('PostgreSQL 16');

    const tz = await pgCtx.appConn.pool.query<{ tz: string }>(
      "SELECT current_setting('TIMEZONE') AS tz",
    );
    expect(tz.rows[0]?.tz).toBe('Asia/Tashkent');
  });

  it('creates the first SYSTEM_ADMIN via one-time CLI, enforces password strength, and blocks second run', async () => {
    await expect(
      createFirstSystemAdmin(pgCtx.appConn.db, {
        email: adminEmail,
        fullName: 'Bosh Administrator',
        password: 'short',
      }),
    ).rejects.toThrow();

    const admin = await createFirstSystemAdmin(pgCtx.appConn.db, {
      email: adminEmail,
      fullName: 'Bosh Administrator',
      password: adminPassword,
    });
    expect(admin.role).toBe('SYSTEM_ADMIN');
    expect(admin.email).toBe(adminEmail);

    await expect(
      createFirstSystemAdmin(pgCtx.appConn.db, {
        email: 'second.admin@educore.uz',
        fullName: 'Ikkinchi Admin',
        password: randomPassword(),
      }),
    ).rejects.toThrow(/already exists/i);
  });

  it('blocks UPDATE, DELETE, and TRUNCATE on audit_logs for both app role and table owner', async () => {
    const countRes = await pgCtx.appConn.pool.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM audit_logs',
    );
    expect(Number(countRes.rows[0]?.count ?? 0)).toBeGreaterThan(0);

    // Least-privilege runtime role (educore_app)
    await expect(
      pgCtx.appConn.pool.query("UPDATE audit_logs SET action = 'TAMPERED'"),
    ).rejects.toThrow();
    await expect(pgCtx.appConn.pool.query('DELETE FROM audit_logs')).rejects.toThrow();
    await expect(pgCtx.appConn.pool.query('TRUNCATE TABLE audit_logs')).rejects.toThrow();

    // Even table owner / migrator role is blocked by PostgreSQL BEFORE triggers
    await expect(
      pgCtx.adminPool.query("UPDATE audit_logs SET action = 'TAMPERED'"),
    ).rejects.toThrow(/append-only/i);
    await expect(pgCtx.adminPool.query('DELETE FROM audit_logs')).rejects.toThrow(/append-only/i);
    await expect(pgCtx.adminPool.query('TRUNCATE TABLE audit_logs')).rejects.toThrow(
      /append-only/i,
    );
  });

  it('enforces CSRF / Origin check on state-changing requests', async () => {
    const noOrigin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: adminEmail, password: adminPassword },
    });
    expect(noOrigin.statusCode).toBe(403);
    expect(noOrigin.json().error).toBe('CSRF_ORIGIN_MISMATCH');

    const evilOrigin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: 'https://evil.example' },
      payload: { email: adminEmail, password: adminPassword },
    });
    expect(evilOrigin.statusCode).toBe(403);
    expect(evilOrigin.json().error).toBe('CSRF_ORIGIN_MISMATCH');
  });

  it('authenticates with Argon2id, sets HttpOnly cookie, serves /me, and deletes session on logout', async () => {
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: ALLOWED_ORIGIN },
      payload: { email: adminEmail, password: adminPassword },
    });
    expect(loginRes.statusCode).toBe(200);
    const setCookie = String(loginRes.headers['set-cookie']);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');

    const cookie = extractCookie(loginRes.headers['set-cookie']);

    const meRes = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json().user.email).toBe(adminEmail);

    const logoutRes = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { origin: ALLOWED_ORIGIN, cookie },
      payload: {},
    });
    expect(logoutRes.statusCode).toBe(200);

    const meAfterLogout = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie },
    });
    expect(meAfterLogout.statusCode).toBe(401);
  });

  it('enforces BRANCH_ADMIN branch_id CHECK constraint in PostgreSQL and API', async () => {
    // Direct PostgreSQL CHECK constraint test (23514)
    await expect(
      pgCtx.adminPool.query(
        `INSERT INTO users (email, full_name, password_hash, role, branch_id)
         VALUES ($1, $2, $3, 'BRANCH_ADMIN', NULL)`,
        ['invalid.branchadmin@educore.uz', 'No Branch Admin', 'dummyhash'],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    const adminCookie = await loginAs(adminEmail, adminPassword);

    // Create two branches via SYSTEM_ADMIN
    const branchARes = await app.inject({
      method: 'POST',
      url: '/api/branches',
      headers: { origin: ALLOWED_ORIGIN, cookie: adminCookie },
      payload: { name: 'Chilonzor filiali' },
    });
    expect(branchARes.statusCode).toBe(201);
    branchAId = branchARes.json().branch.id;

    // API rejects BRANCH_ADMIN without branchId
    const badUserRes = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { origin: ALLOWED_ORIGIN, cookie: adminCookie },
      payload: {
        email: 'bad.branchadmin@educore.uz',
        fullName: 'Filiallarsiz Admin',
        password: randomPassword(),
        role: 'BRANCH_ADMIN',
        branchId: null,
      },
    });
    expect(badUserRes.statusCode).toBe(400);
    expect(badUserRes.json().error).toBe('ROLE_BRANCH_CONSTRAINT_VIOLATION');

    // Create users across all roles via SYSTEM_ADMIN
    const createUser = async (payload: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: '/api/users',
        headers: { origin: ALLOWED_ORIGIN, cookie: adminCookie },
        payload,
      });

    expect(
      (
        await createUser({
          email: topManagerEmail,
          fullName: 'Sardor Karimov',
          password: topManagerPassword,
          role: 'TOP_MANAGER',
        })
      ).statusCode,
    ).toBe(201);

    // TOP_MANAGER creates second branch (SYSTEM_ADMIN and TOP_MANAGER manage branches)
    const topCookie = await loginAs(topManagerEmail, topManagerPassword);
    const branchBRes = await app.inject({
      method: 'POST',
      url: '/api/branches',
      headers: { origin: ALLOWED_ORIGIN, cookie: topCookie },
      payload: { name: 'Yunusobod filiali' },
    });
    expect(branchBRes.statusCode).toBe(201);
    branchBId = branchBRes.json().branch.id;

    // Obsolete MANAGER role is rejected by API validation and PostgreSQL enum
    const managerRejectRes = await createUser({
      email: 'manager@educore.uz',
      fullName: 'Dilnoza Rahimova',
      password: randomPassword(),
      role: 'MANAGER',
    });
    expect(managerRejectRes.statusCode).toBe(400);

    // TOP_MANAGER has equivalent user-management permissions to SYSTEM_ADMIN
    const branchAdminARes = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { origin: ALLOWED_ORIGIN, cookie: topCookie },
      payload: {
        email: branchAdminAEmail,
        fullName: 'Azizbek Tursunov',
        password: branchAdminAPassword,
        role: 'BRANCH_ADMIN',
        branchId: branchAId,
      },
    });
    expect(branchAdminARes.statusCode).toBe(201);

    expect(
      (
        await createUser({
          email: branchAdminBEmail,
          fullName: 'Madina Alimova',
          password: branchAdminBPassword,
          role: 'BRANCH_ADMIN',
          branchId: branchBId,
        })
      ).statusCode,
    ).toBe(201);

    const teacherRes = await createUser({
      email: teacherAEmail,
      fullName: 'Jasur Qodirov',
      password: teacherAPassword,
      role: 'TEACHER',
      branchId: branchAId,
    });
    expect(teacherRes.statusCode).toBe(201);
    teacherAId = teacherRes.json().user.id;
  });

  it('enforces role permissions and strict branch isolation', async () => {
    const topCookie = await loginAs(topManagerEmail, topManagerPassword);
    const branchACookie = await loginAs(branchAdminAEmail, branchAdminAPassword);
    const teacherACookie = await loginAs(teacherAEmail, teacherAPassword);

    // TOP_MANAGER can list users just like SYSTEM_ADMIN
    const topUsersRes = await app.inject({
      method: 'GET',
      url: '/api/users',
      headers: { cookie: topCookie },
    });
    expect(topUsersRes.statusCode).toBe(200);
    expect(topUsersRes.json().items.length).toBeGreaterThanOrEqual(5);

    // BRANCH_ADMIN cannot create non-TEACHER accounts, and TEACHER cannot create any accounts
    for (const cookie of [branchACookie, teacherACookie]) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/users',
        headers: { origin: ALLOWED_ORIGIN, cookie },
        payload: {
          email: `unauth.${crypto.randomBytes(3).toString('hex')}@educore.uz`,
          fullName: 'Ruxsatsiz',
          password: randomPassword(),
          role: 'BRANCH_ADMIN',
          branchId: branchAId,
        },
      });
      expect(res.statusCode).toBe(403);
    }

    // BRANCH_ADMIN and TEACHER cannot manage branches
    for (const cookie of [branchACookie, teacherACookie]) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/branches',
        headers: { origin: ALLOWED_ORIGIN, cookie },
        payload: { name: 'Ruxsatsiz filial' },
      });
      expect(res.statusCode).toBe(403);
    }

    // BRANCH_ADMIN (Branch A) sees ONLY Branch A and is denied Branch B
    const branchAList = await app.inject({
      method: 'GET',
      url: '/api/branches',
      headers: { cookie: branchACookie },
    });
    expect(branchAList.statusCode).toBe(200);
    const listedBranchIds = branchAList.json().items.map((b: { id: string }) => b.id);
    expect(listedBranchIds).toEqual([branchAId]);

    const ownBranchGet = await app.inject({
      method: 'GET',
      url: `/api/branches/${branchAId}`,
      headers: { cookie: branchACookie },
    });
    expect(ownBranchGet.statusCode).toBe(200);

    const otherBranchGet = await app.inject({
      method: 'GET',
      url: `/api/branches/${branchBId}`,
      headers: { cookie: branchACookie },
    });
    expect(otherBranchGet.statusCode).toBe(403);

    // BRANCH_ADMIN (Branch A) sees ONLY Branch A users
    const branchAUsers = await app.inject({
      method: 'GET',
      url: '/api/users',
      headers: { cookie: branchACookie },
    });
    expect(branchAUsers.statusCode).toBe(200);
    const userBranchIds = branchAUsers
      .json()
      .items.map((u: { branchId: string | null }) => u.branchId);
    expect(userBranchIds.every((id: string | null) => id === branchAId)).toBe(true);
    expect(userBranchIds.length).toBe(2); // branchAdminA + teacherA

    // TEACHER cannot access other branch or /api/users or /api/audit-logs
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/branches/${branchBId}`,
          headers: { cookie: teacherACookie },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/users',
          headers: { cookie: teacherACookie },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/audit-logs',
          headers: { cookie: teacherACookie },
        })
      ).statusCode,
    ).toBe(403);

    // Deactivating a user revokes their active session immediately
    const adminCookie = await loginAs(adminEmail, adminPassword);
    const deactivateRes = await app.inject({
      method: 'PATCH',
      url: `/api/users/${teacherAId}`,
      headers: { origin: ALLOWED_ORIGIN, cookie: adminCookie },
      payload: { isActive: false },
    });
    expect(deactivateRes.statusCode).toBe(200);

    const revokedMe = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: teacherACookie },
    });
    expect(revokedMe.statusCode).toBe(401);
  });

  it('rate limits login independently by email and by IP', async () => {
    app.loginRateLimiter.clear();

    // 1. Email limit (emailMax = 3) across different IPs
    for (let i = 1; i <= 3; i += 1) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: `10.0.0.${i}`,
        headers: { origin: ALLOWED_ORIGIN },
        payload: { email: topManagerEmail, password: 'WrongPassword123!' },
      });
      expect(res.statusCode).toBe(401);
    }

    const emailBlocked = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '10.0.0.99',
      headers: { origin: ALLOWED_ORIGIN },
      payload: { email: topManagerEmail, password: topManagerPassword },
    });
    expect(emailBlocked.statusCode).toBe(429);
    expect(emailBlocked.json().reason).toBe('EMAIL_LIMIT');
    expect(Number(emailBlocked.headers['retry-after'])).toBeGreaterThan(0);

    // 2. IP limit (ipMax = 6) across different emails from the same IP
    app.loginRateLimiter.clear();
    const attackerIp = '198.51.100.42';
    for (let i = 1; i <= 6; i += 1) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: attackerIp,
        headers: { origin: ALLOWED_ORIGIN },
        payload: { email: `probe${i}@educore.uz`, password: 'WrongPassword123!' },
      });
      expect(res.statusCode).toBe(401);
    }

    const ipBlocked = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: attackerIp,
      headers: { origin: ALLOWED_ORIGIN },
      payload: { email: adminEmail, password: adminPassword },
    });
    expect(ipBlocked.statusCode).toBe(429);
    expect(ipBlocked.json().reason).toBe('IP_LIMIT');
    expect(Number(ipBlocked.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('rejects TEACHER with branch_id = NULL in PostgreSQL and API', async () => {
    await expect(
      pgCtx.adminPool.query(
        `INSERT INTO users (email, full_name, password_hash, role, branch_id)
         VALUES ($1, $2, $3, 'TEACHER', NULL)`,
        ['teacher.nobranch.sql@educore.uz', 'Filiallarsiz Ustoz', 'dummyhash'],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    const adminCookie = await loginAs(adminEmail, adminPassword);
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { origin: ALLOWED_ORIGIN, cookie: adminCookie },
      payload: {
        email: 'teacher.nobranch@educore.uz',
        fullName: 'Guruh Ustoz',
        password: randomPassword(),
        role: 'TEACHER',
        branchId: null,
      },
    });
    expect(createRes.statusCode).toBe(400);
    expect(createRes.json().error).toBe('ROLE_BRANCH_CONSTRAINT_VIOLATION');
  });

  it('enforces Secure session cookie in production and rejects COOKIE_SECURE=false', async () => {
    expect(() =>
      loadEnv({
        NODE_ENV: 'production',
        DATABASE_URL: pgCtx.appDatabaseUrl,
        COOKIE_SECURE: 'false',
      }),
    ).toThrow(/COOKIE_SECURE cannot be false in production/);

    const prodEnv = loadEnv({
      NODE_ENV: 'production',
      DATABASE_URL: pgCtx.appDatabaseUrl,
      ALLOWED_ORIGINS: 'https://educore.uz',
    });
    expect(prodEnv.COOKIE_SECURE).toBe(true);

    const prodApp = await buildApp({ db: pgCtx.appConn.db, env: prodEnv, logger: false });
    try {
      const loginRes = await prodApp.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { origin: 'https://educore.uz' },
        payload: { email: adminEmail, password: adminPassword },
      });
      expect(loginRes.statusCode).toBe(200);
      const setCookie = String(loginRes.headers['set-cookie']);
      expect(setCookie).toContain('HttpOnly');
      expect(setCookie).toContain('SameSite=Lax');
      expect(setCookie).toContain('Secure');
    } finally {
      await prodApp.close();
    }
  });
});
