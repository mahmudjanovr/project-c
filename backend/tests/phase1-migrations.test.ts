import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../src/db/migrate.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MIGRATIONS_DIR = path.resolve(__dirname, '../drizzle');

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Could not determine free port')));
        return;
      }
      const port = addr.port;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
    server.on('error', reject);
  });
}

async function withTempPgAtMigration(
  stopAfterFile: string,
  fn: (ctx: { adminPool: pg.Pool; adminDatabaseUrl: string }) => Promise<void>,
): Promise<void> {
  const port = await getFreePort();
  const superUser = 'educore_migrator';
  const superPass = crypto.randomBytes(16).toString('hex');
  const dbName = `educore_mig_${crypto.randomBytes(4).toString('hex')}`;
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'educore-mig-pg16-'));

  const embedded = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: superUser,
    password: superPass,
    port,
    persistent: false,
    onLog: () => undefined,
    onError: () => undefined,
  });

  await embedded.initialise();
  await embedded.start();

  const baseUrl = `postgres://${encodeURIComponent(superUser)}:${encodeURIComponent(superPass)}@127.0.0.1:${port}/postgres`;
  const setupClient = new pg.Client({ connectionString: baseUrl });
  await setupClient.connect();
  try {
    await setupClient.query(`CREATE DATABASE "${dbName}"`);
  } finally {
    await setupClient.end();
  }

  const adminDatabaseUrl = `postgres://${encodeURIComponent(superUser)}:${encodeURIComponent(superPass)}@127.0.0.1:${port}/${dbName}`;
  const adminPool = new pg.Pool({
    connectionString: adminDatabaseUrl,
    options: '-c timezone=Asia/Tashkent',
  });

  try {
    await adminPool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const allFiles = (await fs.readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
    for (const file of allFiles) {
      const sql = await fs.readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
      await adminPool.query('BEGIN');
      try {
        await adminPool.query(sql);
        await adminPool.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
        await adminPool.query('COMMIT');
      } catch (err) {
        await adminPool.query('ROLLBACK');
        throw err;
      }
      if (file === stopAfterFile) break;
    }

    await fn({ adminPool, adminDatabaseUrl });
  } finally {
    await adminPool.end();
    await embedded.stop();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

describe('EduCore Phase 1 — Migration Upgrade Safety (Real PostgreSQL 16)', () => {
  it('C1: migration 0004 splits a shared legacy subject across branches while preserving groups and active memberships', async () => {
    await withTempPgAtMigration('0002_slice2_academics.sql', async ({ adminPool, adminDatabaseUrl }) => {
      // Seed 2 branches, 1 shared legacy subject, groups in both branches, and active memberships in both branches
      const bA = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO branches (name) VALUES ('Chilonzor Legacy') RETURNING id`,
        )
      ).rows[0]!.id;
      const bB = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO branches (name) VALUES ('Yunusobod Legacy') RETURNING id`,
        )
      ).rows[0]!.id;

      const legacySubjectId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO subjects (name) VALUES ('Matematika') RETURNING id`,
        )
      ).rows[0]!.id;

      const gAId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
           VALUES ($1, $2, 'Math A-1', 'ODD', '09:00', '10:30') RETURNING id`,
          [bA, legacySubjectId],
        )
      ).rows[0]!.id;

      const gBId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
           VALUES ($1, $2, 'Math B-1', 'EVEN', '14:00', '15:30') RETURNING id`,
          [bB, legacySubjectId],
        )
      ).rows[0]!.id;

      const sAId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO students (branch_id, full_name) VALUES ($1, 'Ali Legacy') RETURNING id`,
          [bA],
        )
      ).rows[0]!.id;

      const sBId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO students (branch_id, full_name) VALUES ($1, 'Vali Legacy') RETURNING id`,
          [bB],
        )
      ).rows[0]!.id;

      const memAId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
           VALUES ($1, $2, $3, $4, now()) RETURNING id`,
          [bA, sAId, gAId, legacySubjectId],
        )
      ).rows[0]!.id;

      const memBId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
           VALUES ($1, $2, $3, $4, now()) RETURNING id`,
          [bB, sBId, gBId, legacySubjectId],
        )
      ).rows[0]!.id;

      // Apply remaining migrations (0003, 0004, ...)
      const applied = await applyMigrations(adminDatabaseUrl);
      expect(applied).toContain('0003_phase1_rbac_and_teacher_branch.sql');
      expect(applied).toContain('0004_phase1_branch_scoped_subjects.sql');

      // Verify 2 branch-scoped subjects exist with name 'Matematika', one per branch
      const subjectsRes = await adminPool.query<{ id: string; branch_id: string; name: string }>(
        `SELECT id, branch_id, name FROM subjects ORDER BY branch_id`,
      );
      expect(subjectsRes.rows.length).toBe(2);
      expect(new Set(subjectsRes.rows.map((s) => s.branch_id))).toEqual(new Set([bA, bB]));
      expect(subjectsRes.rows.every((s) => s.name === 'Matematika')).toBe(true);
      expect(subjectsRes.rows.some((s) => s.id === legacySubjectId)).toBe(true);

      // Verify both groups preserved their IDs and point to their own branch's subject
      const groupsRes = await adminPool.query<{
        id: string;
        branch_id: string;
        subject_id: string;
        subject_branch_id: string;
      }>(
        `SELECT g.id, g.branch_id, g.subject_id, s.branch_id AS subject_branch_id
           FROM groups g
           JOIN subjects s ON s.id = g.subject_id`,
      );
      expect(groupsRes.rows.length).toBe(2);
      expect(new Set(groupsRes.rows.map((g) => g.id))).toEqual(new Set([gAId, gBId]));
      expect(groupsRes.rows.every((g) => g.branch_id === g.subject_branch_id)).toBe(true);

      // Verify both memberships preserved their IDs and match their group's (branch_id, subject_id)
      const memsRes = await adminPool.query<{
        id: string;
        branch_id: string;
        subject_id: string;
        group_subject_id: string;
      }>(
        `SELECT gm.id, gm.branch_id, gm.subject_id, g.subject_id AS group_subject_id
           FROM group_memberships gm
           JOIN groups g ON g.id = gm.group_id`,
      );
      expect(memsRes.rows.length).toBe(2);
      expect(new Set(memsRes.rows.map((m) => m.id))).toEqual(new Set([memAId, memBId]));
      expect(memsRes.rows.every((m) => m.subject_id === m.group_subject_id)).toBe(true);

      // Verify composite FK gm_group_same_branch_subject_fk is restored and active
      const fkCheck = await adminPool.query<{ conname: string }>(
        `SELECT conname FROM pg_constraint WHERE conname = 'gm_group_same_branch_subject_fk'`,
      );
      expect(fkCheck.rowCount).toBe(1);
    });
  });

  it('preserves historical MANAGER audit_logs rows intact when migration 0003 removes MANAGER from user_role', async () => {
    await withTempPgAtMigration('0002_slice2_academics.sql', async ({ adminPool, adminDatabaseUrl }) => {
      await adminPool.query(
        `INSERT INTO audit_logs (actor_role, action, entity_type, entity_id, metadata)
         VALUES ('MANAGER', 'LEGACY_ACTION', 'system', 'legacy-1', '{"legacy":true}'::jsonb)`,
      );

      const applied = await applyMigrations(adminDatabaseUrl);
      expect(applied).toContain('0003_phase1_rbac_and_teacher_branch.sql');

      const auditRes = await adminPool.query<{ actor_role: string; action: string }>(
        `SELECT actor_role, action FROM audit_logs WHERE entity_id = 'legacy-1'`,
      );
      expect(auditRes.rows).toEqual([{ actor_role: 'MANAGER', action: 'LEGACY_ACTION' }]);
    });
  });

  it('aborts migration 0003 if obsolete MANAGER user or branchless TEACHER exists, and aborts 0004 on ambiguous unreferenced subject', async () => {
    // 1. 0003 rejects existing MANAGER user
    await withTempPgAtMigration('0002_slice2_academics.sql', async ({ adminPool, adminDatabaseUrl }) => {
      await adminPool.query(
        `INSERT INTO users (email, full_name, password_hash, role, branch_id)
         VALUES ('old.mgr@educore.uz', 'Old Manager', 'dummyhash', 'MANAGER', NULL)`,
      );
      await expect(applyMigrations(adminDatabaseUrl)).rejects.toThrow(/obsolete role MANAGER/i);
    });

    // 2. 0003 rejects existing branchless TEACHER
    await withTempPgAtMigration('0002_slice2_academics.sql', async ({ adminPool, adminDatabaseUrl }) => {
      await adminPool.query(
        `INSERT INTO users (email, full_name, password_hash, role, branch_id)
         VALUES ('old.teacher@educore.uz', 'Branchless Teacher', 'dummyhash', 'TEACHER', NULL)`,
      );
      await expect(applyMigrations(adminDatabaseUrl)).rejects.toThrow(/branch_id IS NULL/i);
    });

    // 3. 0004 rejects unreferenced subject when multiple branches exist
    await withTempPgAtMigration('0003_phase1_rbac_and_teacher_branch.sql', async ({ adminPool, adminDatabaseUrl }) => {
      await adminPool.query(`INSERT INTO branches (name) VALUES ('Branch One'), ('Branch Two')`);
      await adminPool.query(`INSERT INTO subjects (name) VALUES ('Orphan Subject')`);
      await expect(applyMigrations(adminDatabaseUrl)).rejects.toThrow(/has no groups/i);
    });
  });
});
