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

  it('C1 regression: migration 0004 preserves active and historical (closed) memberships across subject branch split and keeps constraints active', async () => {
    await withTempPgAtMigration('0002_slice2_academics.sql', async ({ adminPool, adminDatabaseUrl }) => {
      // Seed 2 branches and sort by UUID so we deterministically target the non-primary branch (v_branch_ids[2])
      const branchRows = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO branches (name)
           VALUES ('Chilonzor Historical'), ('Yunusobod Historical')
           RETURNING id`,
        )
      ).rows;
      const sortedBranches = (
        await adminPool.query<{ id: string }>(
          `SELECT id FROM branches WHERE id = ANY($1::uuid[]) ORDER BY id ASC`,
          [branchRows.map((r) => r.id)],
        )
      ).rows;
      const primaryBranchId = sortedBranches[0]!.id;
      const nonPrimaryBranchId = sortedBranches[1]!.id;

      // One legacy global subject shared between both branches
      const legacySubjectId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO subjects (name) VALUES ('Fizika') RETURNING id`,
        )
      ).rows[0]!.id;

      // Groups in both branches referencing the same legacy subject
      const gPrimaryId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
           VALUES ($1, $2, 'Physics Primary-1', 'ODD', '09:00', '10:30') RETURNING id`,
          [primaryBranchId, legacySubjectId],
        )
      ).rows[0]!.id;

      const gNonPrimaryOldId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
           VALUES ($1, $2, 'Physics Split-1', 'ODD', '11:00', '12:30') RETURNING id`,
          [nonPrimaryBranchId, legacySubjectId],
        )
      ).rows[0]!.id;

      const gNonPrimaryCurrentId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
           VALUES ($1, $2, 'Physics Split-2', 'EVEN', '14:00', '15:30') RETURNING id`,
          [nonPrimaryBranchId, legacySubjectId],
        )
      ).rows[0]!.id;

      const studentPrimaryId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO students (branch_id, full_name) VALUES ($1, 'Sardor Primary') RETURNING id`,
          [primaryBranchId],
        )
      ).rows[0]!.id;

      const studentNonPrimaryId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO students (branch_id, full_name) VALUES ($1, 'Dilshod Historical') RETURNING id`,
          [nonPrimaryBranchId],
        )
      ).rows[0]!.id;

      // Active membership in primary branch
      const activePrimaryMemId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
           VALUES ($1, $2, $3, $4, now()) RETURNING id`,
          [primaryBranchId, studentPrimaryId, gPrimaryId, legacySubjectId],
        )
      ).rows[0]!.id;

      // Historical (closed) membership in non-primary branch from 30 days ago to 7 days ago.
      // Temporarily disable gm_enforce_rules only during fixture setup to simulate aged pre-0004 history,
      // then re-enable before running migrations.
      await adminPool.query(`ALTER TABLE group_memberships DISABLE TRIGGER gm_enforce_rules`);
      const closedNonPrimaryMemId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO group_memberships
             (branch_id, student_id, group_id, subject_id, effective_from, effective_to, created_at)
           VALUES (
             $1,
             $2,
             $3,
             $4,
             now() - interval '30 days',
             now() - interval '7 days',
             now() - interval '30 days'
           )
           RETURNING id`,
          [nonPrimaryBranchId, studentNonPrimaryId, gNonPrimaryOldId, legacySubjectId],
        )
      ).rows[0]!.id;
      await adminPool.query(`ALTER TABLE group_memberships ENABLE TRIGGER gm_enforce_rules`);

      // Active membership for the same student in a second group in the non-primary branch
      const activeNonPrimaryMemId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
           VALUES ($1, $2, $3, $4, now()) RETURNING id`,
          [nonPrimaryBranchId, studentNonPrimaryId, gNonPrimaryCurrentId, legacySubjectId],
        )
      ).rows[0]!.id;

      interface MembershipSnapshot {
        id: string;
        branch_id: string;
        student_id: string;
        group_id: string;
        subject_id: string;
        effective_from: string;
        effective_to: string | null;
        created_at: string;
      }

      const fetchSnapshot = async (): Promise<Map<string, MembershipSnapshot>> => {
        const res = await adminPool.query<MembershipSnapshot>(
          `SELECT id,
                  branch_id,
                  student_id,
                  group_id,
                  subject_id,
                  effective_from::text AS effective_from,
                  effective_to::text AS effective_to,
                  created_at::text AS created_at
             FROM group_memberships
            ORDER BY id`,
        );
        return new Map(res.rows.map((row) => [row.id, row]));
      };

      const beforeMap = await fetchSnapshot();
      expect(beforeMap.size).toBe(3);

      // Apply remaining migrations (0003, 0004, ...)
      const applied = await applyMigrations(adminDatabaseUrl);
      expect(applied).toContain('0003_phase1_rbac_and_teacher_branch.sql');
      expect(applied).toContain('0004_phase1_branch_scoped_subjects.sql');

      // Confirm subject-splitting path actually executed and created a distinct branch-scoped subject
      const subjectsRes = await adminPool.query<{ id: string; branch_id: string; name: string }>(
        `SELECT id, branch_id, name FROM subjects WHERE name = 'Fizika' ORDER BY branch_id ASC`,
      );
      expect(subjectsRes.rows.length).toBe(2);

      const primarySubject = subjectsRes.rows.find((s) => s.branch_id === primaryBranchId);
      const nonPrimarySubject = subjectsRes.rows.find((s) => s.branch_id === nonPrimaryBranchId);
      expect(primarySubject).toBeDefined();
      expect(nonPrimarySubject).toBeDefined();
      expect(primarySubject!.id).toBe(legacySubjectId);
      expect(nonPrimarySubject!.id).not.toBe(legacySubjectId);

      // Verify all active and historical membership rows preserved all immutable fields
      // and updated subject_id to their branch-specific subject
      const afterMap = await fetchSnapshot();
      expect(afterMap.size).toBe(3);

      const expectedSubjects = new Map<string, string>([
        [activePrimaryMemId, primarySubject!.id],
        [closedNonPrimaryMemId, nonPrimarySubject!.id],
        [activeNonPrimaryMemId, nonPrimarySubject!.id],
      ]);

      for (const [memId, expectedSubjectId] of expectedSubjects) {
        const before = beforeMap.get(memId)!;
        const after = afterMap.get(memId)!;
        expect(after).toBeDefined();
        expect(after.id).toBe(before.id);
        expect(after.student_id).toBe(before.student_id);
        expect(after.group_id).toBe(before.group_id);
        expect(after.branch_id).toBe(before.branch_id);
        expect(after.effective_from).toBe(before.effective_from);
        expect(after.effective_to).toBe(before.effective_to);
        expect(after.created_at).toBe(before.created_at);
        expect(after.subject_id).toBe(expectedSubjectId);
      }

      // Specifically confirm historical membership remained closed with its original effective_to
      expect(afterMap.get(closedNonPrimaryMemId)!.effective_to).not.toBeNull();
      expect(afterMap.get(activePrimaryMemId)!.effective_to).toBeNull();
      expect(afterMap.get(activeNonPrimaryMemId)!.effective_to).toBeNull();

      // Verify gm_group_same_branch_subject_fk is restored, validated, and actively enforced
      const fkCheck = await adminPool.query<{ conname: string; convalidated: boolean }>(
        `SELECT conname, convalidated
           FROM pg_constraint
          WHERE conname = 'gm_group_same_branch_subject_fk'`,
      );
      expect(fkCheck.rows).toEqual([
        { conname: 'gm_group_same_branch_subject_fk', convalidated: true },
      ]);

      const extraStudentId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO students (branch_id, full_name) VALUES ($1, 'FK Probe Student') RETURNING id`,
          [nonPrimaryBranchId],
        )
      ).rows[0]!.id;

      await expect(
        adminPool.query(
          `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
           VALUES ($1, $2, $3, $4, now())`,
          [nonPrimaryBranchId, extraStudentId, gNonPrimaryCurrentId, legacySubjectId],
        ),
      ).rejects.toMatchObject({ code: '23503', constraint: 'gm_group_same_branch_subject_fk' });

      // Verify gm_enforce_rules trigger is enabled and actively blocks illegal mutations
      const triggerCheck = await adminPool.query<{ tgname: string; tgenabled: string }>(
        `SELECT tgname, tgenabled
           FROM pg_trigger
          WHERE tgrelid = 'group_memberships'::regclass
            AND tgname = 'gm_enforce_rules'
            AND NOT tgisinternal`,
      );
      expect(triggerCheck.rows).toEqual([{ tgname: 'gm_enforce_rules', tgenabled: 'O' }]);

      // Active membership: mutating subject_id is rejected by gm_enforce_rules
      await expect(
        adminPool.query(
          `UPDATE group_memberships SET subject_id = $1 WHERE id = $2`,
          [legacySubjectId, activeNonPrimaryMemId],
        ),
      ).rejects.toThrow(/Only closing effective_to is allowed on membership/i);

      // Backdated insert is rejected by gm_enforce_rules
      await expect(
        adminPool.query(
          `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
           VALUES ($1, $2, $3, $4, now() - interval '2 days')`,
          [nonPrimaryBranchId, extraStudentId, gNonPrimaryCurrentId, nonPrimarySubject!.id],
        ),
      ).rejects.toThrow(/Backdating membership is prohibited/i);

      // Historical (closed) membership immutability: UPDATE and DELETE are rejected
      await expect(
        adminPool.query(
          `UPDATE group_memberships SET effective_to = now() + interval '1 day' WHERE id = $1`,
          [closedNonPrimaryMemId],
        ),
      ).rejects.toThrow(/Closed membership cannot be modified/i);

      await expect(
        adminPool.query(
          `UPDATE group_memberships SET subject_id = $1 WHERE id = $2`,
          [legacySubjectId, closedNonPrimaryMemId],
        ),
      ).rejects.toThrow(/Closed membership cannot be modified/i);

      await expect(
        adminPool.query(`DELETE FROM group_memberships WHERE id = $1`, [closedNonPrimaryMemId]),
      ).rejects.toThrow(/DELETE is prohibited on group_memberships/i);
    });
  });

  it('C1.2 regression: migration 0004 splits multiple shared legacy subjects across 3+ branches preserving active and historical memberships', async () => {
    await withTempPgAtMigration('0003_phase1_rbac_and_teacher_branch.sql', async ({ adminPool, adminDatabaseUrl }) => {
      // Seed 3 branches and sort by UUID so primary (v_branch_ids[1]) and non-primary (v_branch_ids[2..3]) are deterministic
      const insertedBranches = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO branches (name)
           VALUES ('Chilonzor Multi'), ('Yunusobod Multi'), ('Mirzo Ulugbek Multi')
           RETURNING id`,
        )
      ).rows;
      const sortedBranches = (
        await adminPool.query<{ id: string }>(
          `SELECT id FROM branches WHERE id = ANY($1::uuid[]) ORDER BY id ASC`,
          [insertedBranches.map((r) => r.id)],
        )
      ).rows;
      const primaryBranchId = sortedBranches[0]!.id;
      const branch2Id = sortedBranches[1]!.id;
      const branch3Id = sortedBranches[2]!.id;
      const allBranches = [primaryBranchId, branch2Id, branch3Id];

      // Seed 2 global legacy subjects shared across all 3 branches
      const legacyAlgebraId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO subjects (name) VALUES ('Algebra') RETURNING id`,
        )
      ).rows[0]!.id;
      const legacyKimyoId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO subjects (name) VALUES ('Kimyo') RETURNING id`,
        )
      ).rows[0]!.id;

      // Seed groups referencing both subjects in all 3 branches
      const groupsByKey = new Map<string, { id: string; branchId: string; subjectName: 'Algebra' | 'Kimyo' }>();
      for (let i = 0; i < allBranches.length; i++) {
        const branchId = allBranches[i]!;
        const algebraGroupId = (
          await adminPool.query<{ id: string }>(
            `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
             VALUES ($1, $2, $3, 'ODD', '09:00', '10:30') RETURNING id`,
            [branchId, legacyAlgebraId, `Algebra B${i + 1}`],
          )
        ).rows[0]!.id;
        groupsByKey.set(`${branchId}:Algebra`, { id: algebraGroupId, branchId, subjectName: 'Algebra' });

        const kimyoGroupId = (
          await adminPool.query<{ id: string }>(
            `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
             VALUES ($1, $2, $3, 'EVEN', '14:00', '15:30') RETURNING id`,
            [branchId, legacyKimyoId, `Kimyo B${i + 1}`],
          )
        ).rows[0]!.id;
        groupsByKey.set(`${branchId}:Kimyo`, { id: kimyoGroupId, branchId, subjectName: 'Kimyo' });
      }

      // Seed 1 student per branch
      const studentByBranch = new Map<string, string>();
      for (let i = 0; i < allBranches.length; i++) {
        const branchId = allBranches[i]!;
        const studentId = (
          await adminPool.query<{ id: string }>(
            `INSERT INTO students (branch_id, full_name) VALUES ($1, $2) RETURNING id`,
            [branchId, `Student Multi ${i + 1}`],
          )
        ).rows[0]!.id;
        studentByBranch.set(branchId, studentId);
      }

      // Seed active memberships across multiple branches & both subjects
      const activeSpecs: Array<{ branchId: string; subjectName: 'Algebra' | 'Kimyo'; legacySubjectId: string }> = [
        { branchId: primaryBranchId, subjectName: 'Algebra', legacySubjectId: legacyAlgebraId },
        { branchId: branch2Id, subjectName: 'Kimyo', legacySubjectId: legacyKimyoId },
        { branchId: branch3Id, subjectName: 'Algebra', legacySubjectId: legacyAlgebraId },
      ];
      for (const spec of activeSpecs) {
        const grp = groupsByKey.get(`${spec.branchId}:${spec.subjectName}`)!;
        await adminPool.query(
          `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
           VALUES ($1, $2, $3, $4, now())`,
          [spec.branchId, studentByBranch.get(spec.branchId)!, grp.id, spec.legacySubjectId],
        );
      }

      // Seed historical (closed) memberships across all 3 branches & both subjects
      const historicalSpecs: Array<{
        branchId: string;
        subjectName: 'Algebra' | 'Kimyo';
        legacySubjectId: string;
        fromDaysAgo: number;
        toDaysAgo: number;
      }> = [
        { branchId: primaryBranchId, subjectName: 'Kimyo', legacySubjectId: legacyKimyoId, fromDaysAgo: 40, toDaysAgo: 15 },
        { branchId: branch2Id, subjectName: 'Algebra', legacySubjectId: legacyAlgebraId, fromDaysAgo: 35, toDaysAgo: 10 },
        { branchId: branch3Id, subjectName: 'Kimyo', legacySubjectId: legacyKimyoId, fromDaysAgo: 25, toDaysAgo: 5 },
      ];
      await adminPool.query(`ALTER TABLE group_memberships DISABLE TRIGGER gm_enforce_rules`);
      for (const spec of historicalSpecs) {
        const grp = groupsByKey.get(`${spec.branchId}:${spec.subjectName}`)!;
        await adminPool.query(
          `INSERT INTO group_memberships
             (branch_id, student_id, group_id, subject_id, effective_from, effective_to, created_at)
           VALUES (
             $1,
             $2,
             $3,
             $4,
             now() - ($5 || ' days')::interval,
             now() - ($6 || ' days')::interval,
             now() - ($5 || ' days')::interval
           )`,
          [
            spec.branchId,
            studentByBranch.get(spec.branchId)!,
            grp.id,
            spec.legacySubjectId,
            spec.fromDaysAgo,
            spec.toDaysAgo,
          ],
        );
      }
      await adminPool.query(`ALTER TABLE group_memberships ENABLE TRIGGER gm_enforce_rules`);

      interface MembershipRow {
        id: string;
        branch_id: string;
        student_id: string;
        group_id: string;
        subject_id: string;
        effective_from: string;
        effective_to: string | null;
        created_at: string;
      }

      const fetchMemberships = async (): Promise<Map<string, MembershipRow>> => {
        const res = await adminPool.query<MembershipRow>(
          `SELECT id,
                  branch_id,
                  student_id,
                  group_id,
                  subject_id,
                  effective_from::text AS effective_from,
                  effective_to::text AS effective_to,
                  created_at::text AS created_at
             FROM group_memberships
            ORDER BY id`,
        );
        return new Map(res.rows.map((row) => [row.id, row]));
      };

      const beforeMemberships = await fetchMemberships();
      expect(beforeMemberships.size).toBe(6);

      // Run remaining migrations (0004, 0005, ...)
      const applied = await applyMigrations(adminDatabaseUrl);
      expect(applied).toContain('0004_phase1_branch_scoped_subjects.sql');

      // 1-3. Every legacy subject is branch-scoped: primary branch retains original ID, other branches get distinct new IDs
      const subjectsRes = await adminPool.query<{ id: string; branch_id: string; name: string }>(
        `SELECT id, branch_id, name FROM subjects ORDER BY name, branch_id`,
      );
      expect(subjectsRes.rows.length).toBe(6);
      expect(new Set(subjectsRes.rows.map((s) => s.id)).size).toBe(6);

      const subjectIdByBranchAndName = new Map<string, string>(
        subjectsRes.rows.map((s) => [`${s.branch_id}:${s.name}`, s.id]),
      );

      expect(subjectIdByBranchAndName.get(`${primaryBranchId}:Algebra`)).toBe(legacyAlgebraId);
      expect(subjectIdByBranchAndName.get(`${primaryBranchId}:Kimyo`)).toBe(legacyKimyoId);

      for (const nonPrimaryId of [branch2Id, branch3Id]) {
        const algId = subjectIdByBranchAndName.get(`${nonPrimaryId}:Algebra`);
        const kimId = subjectIdByBranchAndName.get(`${nonPrimaryId}:Kimyo`);
        expect(algId).toBeDefined();
        expect(kimId).toBeDefined();
        expect(algId).not.toBe(legacyAlgebraId);
        expect(kimId).not.toBe(legacyKimyoId);
      }

      // 4. All 6 groups reference their own branch's specific subject
      const groupsRes = await adminPool.query<{ id: string; branch_id: string; subject_id: string }>(
        `SELECT id, branch_id, subject_id FROM groups`,
      );
      expect(groupsRes.rows.length).toBe(6);
      const groupSubjectAfter = new Map<string, string>();
      for (const expected of groupsByKey.values()) {
        const actual = groupsRes.rows.find((g) => g.id === expected.id);
        const expectedSubjectId = subjectIdByBranchAndName.get(`${expected.branchId}:${expected.subjectName}`)!;
        expect(actual).toBeDefined();
        expect(actual!.branch_id).toBe(expected.branchId);
        expect(actual!.subject_id).toBe(expectedSubjectId);
        groupSubjectAfter.set(actual!.id, actual!.subject_id);
      }

      // 5-6. All active and historical memberships retain original IDs & temporal data; none lost or duplicated
      const afterMemberships = await fetchMemberships();
      expect(afterMemberships.size).toBe(beforeMemberships.size);
      expect(new Set(afterMemberships.keys())).toEqual(new Set(beforeMemberships.keys()));

      let activeCount = 0;
      let historicalCount = 0;
      for (const [memId, before] of beforeMemberships) {
        const after = afterMemberships.get(memId)!;
        expect(after.id).toBe(before.id);
        expect(after.student_id).toBe(before.student_id);
        expect(after.group_id).toBe(before.group_id);
        expect(after.branch_id).toBe(before.branch_id);
        expect(after.effective_from).toBe(before.effective_from);
        expect(after.effective_to).toBe(before.effective_to);
        expect(after.created_at).toBe(before.created_at);
        expect(after.subject_id).toBe(groupSubjectAfter.get(before.group_id));

        if (after.effective_to === null) {
          activeCount++;
        } else {
          historicalCount++;
        }
      }
      expect(activeCount).toBe(3);
      expect(historicalCount).toBe(3);

      // 7. gm_group_same_branch_subject_fk exists and is validated
      const fkCheck = await adminPool.query<{ conname: string; convalidated: boolean }>(
        `SELECT conname, convalidated
           FROM pg_constraint
          WHERE conname = 'gm_group_same_branch_subject_fk'`,
      );
      expect(fkCheck.rows).toEqual([
        { conname: 'gm_group_same_branch_subject_fk', convalidated: true },
      ]);
    });
  });

  it('C1.2a regression: migration 0004 preserves asymmetric branch-scoped subject ownership and metadata', async () => {
    await withTempPgAtMigration('0003_phase1_rbac_and_teacher_branch.sql', async ({ adminPool, adminDatabaseUrl }) => {
      // Seed 3 independent branches without assuming UUID ordering
      const b1 = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO branches (name) VALUES ('Branch Asymmetric 1') RETURNING id`,
        )
      ).rows[0]!.id;
      const b2 = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO branches (name) VALUES ('Branch Asymmetric 2') RETURNING id`,
        )
      ).rows[0]!.id;
      const b3 = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO branches (name) VALUES ('Branch Asymmetric 3') RETURNING id`,
        )
      ).rows[0]!.id;

      // Derive expected primary branch per subject using PostgreSQL's own UUID ordering
      // (matching `array_agg(DISTINCT g.branch_id ORDER BY g.branch_id)` in migration 0004)
      const minBranchUuid = async (branchIds: string[]): Promise<string> => {
        const res = await adminPool.query<{ id: string }>(
          `SELECT id FROM unnest($1::uuid[]) AS t(id) ORDER BY id ASC LIMIT 1`,
          [branchIds],
        );
        return res.rows[0]!.id;
      };

      const expectedPrimarySharedAll = await minBranchUuid([b1, b2, b3]);
      const expectedPrimaryPartial = await minBranchUuid([b2, b3]);

      // Seed 3 legacy subjects with asymmetric branch usage and explicit metadata on SubjectSolo
      const legacySharedAllId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO subjects (name) VALUES ('SubjectSharedAll') RETURNING id`,
        )
      ).rows[0]!.id;

      const legacyPartialId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO subjects (name) VALUES ('SubjectPartial') RETURNING id`,
        )
      ).rows[0]!.id;

      const legacySoloId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO subjects (name, is_active, created_at, updated_at)
           VALUES (
             'SubjectSolo',
             false,
             TIMESTAMPTZ '2024-03-15 08:30:00+05',
             TIMESTAMPTZ '2024-06-20 14:45:00+05'
           )
           RETURNING id`,
        )
      ).rows[0]!.id;

      interface SubjectSnapshot {
        id: string;
        name: string;
        is_active: boolean;
        created_at: string;
        updated_at: string;
      }

      const beforeSubjectsRes = await adminPool.query<SubjectSnapshot>(
        `SELECT id,
                name,
                is_active,
                created_at::text AS created_at,
                updated_at::text AS updated_at
           FROM subjects`,
      );
      const beforeSubjectsByName = new Map(beforeSubjectsRes.rows.map((s) => [s.name, s]));
      expect(beforeSubjectsByName.size).toBe(3);

      // Seed groups:
      // - SubjectSharedAll: B1, B2, B3
      // - SubjectPartial: B2, B3 only
      // - SubjectSolo: B3 only
      type SubjectName = 'SubjectSharedAll' | 'SubjectPartial' | 'SubjectSolo';
      const groupSpecs: Array<{
        branchId: string;
        subjectId: string;
        subjectName: SubjectName;
        groupName: string;
        scheduleDays: 'ODD' | 'EVEN';
        startTime: string;
        endTime: string;
      }> = [
        { branchId: b1, subjectId: legacySharedAllId, subjectName: 'SubjectSharedAll', groupName: 'SharedAll B1', scheduleDays: 'ODD', startTime: '09:00', endTime: '10:30' },
        { branchId: b2, subjectId: legacySharedAllId, subjectName: 'SubjectSharedAll', groupName: 'SharedAll B2', scheduleDays: 'ODD', startTime: '09:00', endTime: '10:30' },
        { branchId: b3, subjectId: legacySharedAllId, subjectName: 'SubjectSharedAll', groupName: 'SharedAll B3', scheduleDays: 'ODD', startTime: '09:00', endTime: '10:30' },
        { branchId: b2, subjectId: legacyPartialId, subjectName: 'SubjectPartial', groupName: 'Partial B2', scheduleDays: 'EVEN', startTime: '11:00', endTime: '12:30' },
        { branchId: b3, subjectId: legacyPartialId, subjectName: 'SubjectPartial', groupName: 'Partial B3', scheduleDays: 'EVEN', startTime: '11:00', endTime: '12:30' },
        { branchId: b3, subjectId: legacySoloId, subjectName: 'SubjectSolo', groupName: 'Solo B3', scheduleDays: 'ODD', startTime: '14:00', endTime: '15:30' },
      ];

      const groupsByKey = new Map<string, { id: string; branchId: string; subjectName: SubjectName }>();
      for (const spec of groupSpecs) {
        const groupId = (
          await adminPool.query<{ id: string }>(
            `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
             VALUES ($1, $2, $3, $4, $5, $6)
             RETURNING id`,
            [spec.branchId, spec.subjectId, spec.groupName, spec.scheduleDays, spec.startTime, spec.endTime],
          )
        ).rows[0]!.id;
        groupsByKey.set(`${spec.branchId}:${spec.subjectName}`, {
          id: groupId,
          branchId: spec.branchId,
          subjectName: spec.subjectName,
        });
      }

      // Seed 1 student per branch
      const studentByBranch = new Map<string, string>();
      for (const [idx, branchId] of [b1, b2, b3].entries()) {
        const studentId = (
          await adminPool.query<{ id: string }>(
            `INSERT INTO students (branch_id, full_name) VALUES ($1, $2) RETURNING id`,
            [branchId, `Asymmetric Student ${idx + 1}`],
          )
        ).rows[0]!.id;
        studentByBranch.set(branchId, studentId);
      }

      // Seed active memberships across all 3 branches and all 3 subject categories
      const activeSpecs: Array<{ branchId: string; subjectName: SubjectName; legacySubjectId: string }> = [
        { branchId: b1, subjectName: 'SubjectSharedAll', legacySubjectId: legacySharedAllId },
        { branchId: b2, subjectName: 'SubjectPartial', legacySubjectId: legacyPartialId },
        { branchId: b3, subjectName: 'SubjectSolo', legacySubjectId: legacySoloId },
      ];
      for (const spec of activeSpecs) {
        const grp = groupsByKey.get(`${spec.branchId}:${spec.subjectName}`)!;
        await adminPool.query(
          `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
           VALUES ($1, $2, $3, $4, now())`,
          [spec.branchId, studentByBranch.get(spec.branchId)!, grp.id, spec.legacySubjectId],
        );
      }

      // Seed historical (closed) memberships across split subjects in B2 and B3
      const historicalSpecs: Array<{
        branchId: string;
        subjectName: SubjectName;
        legacySubjectId: string;
        fromDaysAgo: number;
        toDaysAgo: number;
      }> = [
        { branchId: b2, subjectName: 'SubjectSharedAll', legacySubjectId: legacySharedAllId, fromDaysAgo: 45, toDaysAgo: 15 },
        { branchId: b3, subjectName: 'SubjectPartial', legacySubjectId: legacyPartialId, fromDaysAgo: 35, toDaysAgo: 10 },
        { branchId: b3, subjectName: 'SubjectSharedAll', legacySubjectId: legacySharedAllId, fromDaysAgo: 30, toDaysAgo: 5 },
      ];
      await adminPool.query(`ALTER TABLE group_memberships DISABLE TRIGGER gm_enforce_rules`);
      for (const spec of historicalSpecs) {
        const grp = groupsByKey.get(`${spec.branchId}:${spec.subjectName}`)!;
        await adminPool.query(
          `INSERT INTO group_memberships
             (branch_id, student_id, group_id, subject_id, effective_from, effective_to, created_at)
           VALUES (
             $1,
             $2,
             $3,
             $4,
             now() - ($5 || ' days')::interval,
             now() - ($6 || ' days')::interval,
             now() - ($5 || ' days')::interval
           )`,
          [
            spec.branchId,
            studentByBranch.get(spec.branchId)!,
            grp.id,
            spec.legacySubjectId,
            spec.fromDaysAgo,
            spec.toDaysAgo,
          ],
        );
      }
      await adminPool.query(`ALTER TABLE group_memberships ENABLE TRIGGER gm_enforce_rules`);

      interface MembershipRow {
        id: string;
        branch_id: string;
        student_id: string;
        group_id: string;
        subject_id: string;
        effective_from: string;
        effective_to: string | null;
        created_at: string;
      }

      const fetchMemberships = async (): Promise<Map<string, MembershipRow>> => {
        const res = await adminPool.query<MembershipRow>(
          `SELECT id,
                  branch_id,
                  student_id,
                  group_id,
                  subject_id,
                  effective_from::text AS effective_from,
                  effective_to::text AS effective_to,
                  created_at::text AS created_at
             FROM group_memberships
            ORDER BY id`,
        );
        return new Map(res.rows.map((row) => [row.id, row]));
      };

      const beforeMemberships = await fetchMemberships();
      expect(beforeMemberships.size).toBe(6);

      // Run migration 0004 and subsequent migrations
      const applied = await applyMigrations(adminDatabaseUrl);
      expect(applied).toContain('0004_phase1_branch_scoped_subjects.sql');

      // Verify exact subject counts and absence of unnecessary clones (3 + 2 + 1 = 6 total)
      const afterSubjectsRes = await adminPool.query<{
        id: string;
        branch_id: string;
        name: string;
        is_active: boolean;
        created_at: string;
        updated_at: string;
      }>(
        `SELECT id,
                branch_id,
                name,
                is_active,
                created_at::text AS created_at,
                updated_at::text AS updated_at
           FROM subjects
          ORDER BY name, branch_id`,
      );
      expect(afterSubjectsRes.rows.length).toBe(6);
      expect(new Set(afterSubjectsRes.rows.map((s) => s.id)).size).toBe(6);

      // 1. SubjectSharedAll: exactly 3 records (B1, B2, B3); primary branch retains original ID
      const sharedAllRows = afterSubjectsRes.rows.filter((s) => s.name === 'SubjectSharedAll');
      expect(sharedAllRows.length).toBe(3);
      expect(new Set(sharedAllRows.map((s) => s.branch_id))).toEqual(new Set([b1, b2, b3]));
      for (const row of sharedAllRows) {
        if (row.branch_id === expectedPrimarySharedAll) {
          expect(row.id).toBe(legacySharedAllId);
        } else {
          expect(row.id).not.toBe(legacySharedAllId);
        }
        expect(row.is_active).toBe(beforeSubjectsByName.get('SubjectSharedAll')!.is_active);
        expect(row.created_at).toBe(beforeSubjectsByName.get('SubjectSharedAll')!.created_at);
        expect(row.updated_at).toBe(beforeSubjectsByName.get('SubjectSharedAll')!.updated_at);
      }

      // 2. SubjectPartial: exactly 2 records (B2, B3 only; never cloned to B1); primary branch retains original ID
      const partialRows = afterSubjectsRes.rows.filter((s) => s.name === 'SubjectPartial');
      expect(partialRows.length).toBe(2);
      expect(new Set(partialRows.map((s) => s.branch_id))).toEqual(new Set([b2, b3]));
      expect(partialRows.some((s) => s.branch_id === b1)).toBe(false);
      for (const row of partialRows) {
        if (row.branch_id === expectedPrimaryPartial) {
          expect(row.id).toBe(legacyPartialId);
        } else {
          expect(row.id).not.toBe(legacyPartialId);
        }
        expect(row.is_active).toBe(beforeSubjectsByName.get('SubjectPartial')!.is_active);
        expect(row.created_at).toBe(beforeSubjectsByName.get('SubjectPartial')!.created_at);
        expect(row.updated_at).toBe(beforeSubjectsByName.get('SubjectPartial')!.updated_at);
      }

      // 3. SubjectSolo: exactly 1 record (B3 only), retains original ID, is_active = false, and exact timestamps
      const soloRows = afterSubjectsRes.rows.filter((s) => s.name === 'SubjectSolo');
      expect(soloRows.length).toBe(1);
      const soloRow = soloRows[0]!;
      const beforeSolo = beforeSubjectsByName.get('SubjectSolo')!;
      expect(soloRow.id).toBe(legacySoloId);
      expect(soloRow.branch_id).toBe(b3);
      expect(soloRow.is_active).toBe(false);
      expect(soloRow.created_at).toBe(beforeSolo.created_at);
      expect(soloRow.updated_at).toBe(beforeSolo.updated_at);

      // 4. All 6 original groups remain valid and point to their own branch's specific subject
      const subjectIdByBranchAndName = new Map<string, string>(
        afterSubjectsRes.rows.map((s) => [`${s.branch_id}:${s.name}`, s.id]),
      );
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
      expect(groupsRes.rows.length).toBe(6);
      const groupSubjectAfter = new Map<string, string>();
      for (const expected of groupsByKey.values()) {
        const actual = groupsRes.rows.find((g) => g.id === expected.id);
        const expectedSubjectId = subjectIdByBranchAndName.get(`${expected.branchId}:${expected.subjectName}`)!;
        expect(actual).toBeDefined();
        expect(actual!.branch_id).toBe(expected.branchId);
        expect(actual!.subject_branch_id).toBe(expected.branchId);
        expect(actual!.subject_id).toBe(expectedSubjectId);
        groupSubjectAfter.set(actual!.id, actual!.subject_id);
      }

      // 5. All active and historical memberships remain intact with updated branch-scoped subject_id
      const afterMemberships = await fetchMemberships();
      expect(afterMemberships.size).toBe(beforeMemberships.size);
      expect(new Set(afterMemberships.keys())).toEqual(new Set(beforeMemberships.keys()));

      let activeCount = 0;
      let historicalCount = 0;
      for (const [memId, before] of beforeMemberships) {
        const after = afterMemberships.get(memId)!;
        expect(after.id).toBe(before.id);
        expect(after.student_id).toBe(before.student_id);
        expect(after.group_id).toBe(before.group_id);
        expect(after.branch_id).toBe(before.branch_id);
        expect(after.effective_from).toBe(before.effective_from);
        expect(after.effective_to).toBe(before.effective_to);
        expect(after.created_at).toBe(before.created_at);
        expect(after.subject_id).toBe(groupSubjectAfter.get(before.group_id));

        if (after.effective_to === null) {
          activeCount++;
        } else {
          historicalCount++;
        }
      }
      expect(activeCount).toBe(3);
      expect(historicalCount).toBe(3);
    });
  });

  it('C1.2b regression (Scenario A): migration 0004 preserves valid pre-assigned subjects.branch_id ownership and enforces immutability', async () => {
    await withTempPgAtMigration('0003_phase1_rbac_and_teacher_branch.sql', async ({ adminPool, adminDatabaseUrl }) => {
      // 1. Seed 2 independent branches
      const b1 = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO branches (name) VALUES ('Preassign Valid B1') RETURNING id`,
        )
      ).rows[0]!.id;
      const b2 = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO branches (name) VALUES ('Preassign Valid B2') RETURNING id`,
        )
      ).rows[0]!.id;

      // 2. Operator pre-remediation: add nullable subjects.branch_id matching migration 0004's contract
      await adminPool.query(`
        ALTER TABLE subjects
          ADD COLUMN IF NOT EXISTS branch_id UUID NULL REFERENCES branches(id) ON DELETE RESTRICT
      `);

      // 3. Assign an otherwise orphaned subject (no groups) to B2 with explicit metadata
      const orphanSubjectId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO subjects (branch_id, name, is_active, created_at, updated_at)
           VALUES (
             $1,
             'Preassigned Orphan',
             false,
             TIMESTAMPTZ '2024-02-10 09:15:00+05',
             TIMESTAMPTZ '2024-05-18 16:20:00+05'
           )
           RETURNING id`,
          [b2],
        )
      ).rows[0]!.id;

      const beforeSubject = (
        await adminPool.query<{
          id: string;
          branch_id: string;
          name: string;
          is_active: boolean;
          created_at: string;
          updated_at: string;
        }>(
          `SELECT id,
                  branch_id,
                  name,
                  is_active,
                  created_at::text AS created_at,
                  updated_at::text AS updated_at
             FROM subjects
            WHERE id = $1`,
          [orphanSubjectId],
        )
      ).rows[0]!;

      // 4. Execute migration 0004 and subsequent migrations
      const applied = await applyMigrations(adminDatabaseUrl);
      expect(applied).toContain('0004_phase1_branch_scoped_subjects.sql');

      // 5. Verify exact preservation with no unnecessary clones
      const afterSubjects = (
        await adminPool.query<{
          id: string;
          branch_id: string;
          name: string;
          is_active: boolean;
          created_at: string;
          updated_at: string;
        }>(
          `SELECT id,
                  branch_id,
                  name,
                  is_active,
                  created_at::text AS created_at,
                  updated_at::text AS updated_at
             FROM subjects`,
        )
      ).rows;

      expect(afterSubjects.length).toBe(1);
      expect(afterSubjects[0]).toEqual(beforeSubject);
      expect(afterSubjects[0]!.id).toBe(orphanSubjectId);
      expect(afterSubjects[0]!.branch_id).toBe(b2);

      // 6. Verify subjects_immutable_branch trigger is enabled and rejects branch changes
      const triggerCheck = await adminPool.query<{ tgname: string; tgenabled: string }>(
        `SELECT tgname, tgenabled
           FROM pg_trigger
          WHERE tgrelid = 'subjects'::regclass
            AND tgname = 'subjects_immutable_branch'
            AND NOT tgisinternal`,
      );
      expect(triggerCheck.rows).toEqual([{ tgname: 'subjects_immutable_branch', tgenabled: 'O' }]);

      await expect(
        adminPool.query(`UPDATE subjects SET branch_id = $1 WHERE id = $2`, [b1, orphanSubjectId]),
      ).rejects.toMatchObject({
        code: '55000',
        message: expect.stringMatching(/subjects\.branch_id is immutable/i),
      });
    });
  });

  it('C1.2b regression (Scenario B): migration 0004 rejects conflicting pre-assigned subjects.branch_id and rolls back cleanly', async () => {
    await withTempPgAtMigration('0003_phase1_rbac_and_teacher_branch.sql', async ({ adminPool, adminDatabaseUrl }) => {
      // Seed 2 branches
      const b1 = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO branches (name) VALUES ('Preassign Conflict B1') RETURNING id`,
        )
      ).rows[0]!.id;
      const b2 = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO branches (name) VALUES ('Preassign Conflict B2') RETURNING id`,
        )
      ).rows[0]!.id;

      // Operator pre-remediation adds subjects.branch_id, then assigns subject to B2
      // while an existing group referencing it belongs to B1
      await adminPool.query(`
        ALTER TABLE subjects
          ADD COLUMN IF NOT EXISTS branch_id UUID NULL REFERENCES branches(id) ON DELETE RESTRICT
      `);

      const conflictSubjectId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO subjects (branch_id, name, is_active, created_at, updated_at)
           VALUES (
             $1,
             'Conflicting Subject',
             true,
             TIMESTAMPTZ '2024-04-01 10:00:00+05',
             TIMESTAMPTZ '2024-04-02 12:00:00+05'
           )
           RETURNING id`,
          [b2],
        )
      ).rows[0]!.id;

      const groupB1Id = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
           VALUES ($1, $2, 'Conflict Group B1', 'ODD', '09:00', '10:30')
           RETURNING id`,
          [b1, conflictSubjectId],
        )
      ).rows[0]!.id;

      const beforeSubject = (
        await adminPool.query<{
          id: string;
          branch_id: string;
          name: string;
          is_active: boolean;
          created_at: string;
          updated_at: string;
        }>(
          `SELECT id,
                  branch_id,
                  name,
                  is_active,
                  created_at::text AS created_at,
                  updated_at::text AS updated_at
             FROM subjects`,
        )
      ).rows;

      const beforeGroup = (
        await adminPool.query<{ id: string; branch_id: string; subject_id: string; name: string }>(
          `SELECT id, branch_id, subject_id, name FROM groups`,
        )
      ).rows;

      // Migration 0004 must reject the cross-branch conflict via groups_same_branch_subject_fk (23503)
      await expect(applyMigrations(adminDatabaseUrl)).rejects.toMatchObject({
        code: '23503',
        constraint: 'groups_same_branch_subject_fk',
      });

      // Verify transactional rollback left pre-migration state completely intact
      const migCheck = await adminPool.query<{ filename: string }>(
        `SELECT filename FROM schema_migrations WHERE filename = '0004_phase1_branch_scoped_subjects.sql'`,
      );
      expect(migCheck.rowCount).toBe(0);

      // No silent ownership rewrite and no subject clones
      const afterSubject = (
        await adminPool.query<{
          id: string;
          branch_id: string;
          name: string;
          is_active: boolean;
          created_at: string;
          updated_at: string;
        }>(
          `SELECT id,
                  branch_id,
                  name,
                  is_active,
                  created_at::text AS created_at,
                  updated_at::text AS updated_at
             FROM subjects`,
        )
      ).rows;
      expect(afterSubject).toEqual(beforeSubject);

      const afterGroup = (
        await adminPool.query<{ id: string; branch_id: string; subject_id: string; name: string }>(
          `SELECT id, branch_id, subject_id, name FROM groups`,
        )
      ).rows;
      expect(afterGroup).toEqual(beforeGroup);

      // Schema changes from 0004 were rolled back: branch_id remains nullable,
      // subjects_name_key still exists, and 0004 constraints/triggers are absent
      const colNullability = await adminPool.query<{ is_nullable: string }>(
        `SELECT is_nullable
           FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'subjects'
            AND column_name = 'branch_id'`,
      );
      expect(colNullability.rows).toEqual([{ is_nullable: 'YES' }]);

      const constraintCheck = await adminPool.query<{ conname: string }>(
        `SELECT conname
           FROM pg_constraint
          WHERE conname IN (
            'subjects_name_key',
            'subjects_branch_name_unique',
            'subjects_branch_id_unique',
            'groups_same_branch_subject_fk'
          )
          ORDER BY conname`,
      );
      expect(constraintCheck.rows).toEqual([{ conname: 'subjects_name_key' }]);

      const triggerCheck = await adminPool.query<{ tgname: string }>(
        `SELECT tgname
           FROM pg_trigger
          WHERE tgrelid = 'subjects'::regclass
            AND tgname IN ('subjects_immutable_branch', 'subjects_no_delete')
            AND NOT tgisinternal`,
      );
      expect(triggerCheck.rowCount).toBe(0);
    });
  });

  it('C1.2c regression: migration 0004 preserves multi-group memberships, adjacent scheduled and historical lessons, and teacher assignments across 3+ branches', async () => {
    await withTempPgAtMigration('0003_phase1_rbac_and_teacher_branch.sql', async ({ adminPool, adminDatabaseUrl }) => {
      // 1. Seed 3 independent branches and sort deterministically by UUID so nonPrimary1 & nonPrimary2 undergo 0004 split
      const insertedBranches = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO branches (name)
           VALUES ('MultiLesson B1'), ('MultiLesson B2'), ('MultiLesson B3')
           RETURNING id`,
        )
      ).rows;
      const sortedBranches = (
        await adminPool.query<{ id: string }>(
          `SELECT id FROM branches WHERE id = ANY($1::uuid[]) ORDER BY id ASC`,
          [insertedBranches.map((r) => r.id)],
        )
      ).rows;
      const primaryBranchId = sortedBranches[0]!.id;
      const nonPrimary1Id = sortedBranches[1]!.id;
      const nonPrimary2Id = sortedBranches[2]!.id;

      // 2. Seed 2 shared legacy subjects split across all 3 branches
      const legacyMathId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO subjects (name) VALUES ('Matematika MultiLesson') RETURNING id`,
        )
      ).rows[0]!.id;
      const legacyEngId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO subjects (name) VALUES ('Ingliz tili MultiLesson') RETURNING id`,
        )
      ).rows[0]!.id;

      // 3. Seed groups across all 3 branches
      // Primary branch: 1 Math group
      const gPrimaryMathId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
           VALUES ($1, $2, 'Primary Math-1', 'ODD', '09:00', '10:30') RETURNING id`,
          [primaryBranchId, legacyMathId],
        )
      ).rows[0]!.id;
      const gPrimaryEngId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
           VALUES ($1, $2, 'Primary Eng-1', 'EVEN', '11:00', '12:30') RETURNING id`,
          [primaryBranchId, legacyEngId],
        )
      ).rows[0]!.id;

      // Non-primary branch 1: 2 active groups (adjacent 09:00-10:30 & 10:30-12:00) + 1 historical Math group
      const gNp1MathActiveId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
           VALUES ($1, $2, 'NP1 Math Active', 'ODD', '09:00', '10:30') RETURNING id`,
          [nonPrimary1Id, legacyMathId],
        )
      ).rows[0]!.id;
      const gNp1EngActiveId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
           VALUES ($1, $2, 'NP1 Eng Active', 'ODD', '10:30', '12:00') RETURNING id`,
          [nonPrimary1Id, legacyEngId],
        )
      ).rows[0]!.id;
      const gNp1MathHistId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
           VALUES ($1, $2, 'NP1 Math Historical', 'EVEN', '14:00', '15:30') RETURNING id`,
          [nonPrimary1Id, legacyMathId],
        )
      ).rows[0]!.id;

      // Non-primary branch 2: Math + Eng groups
      const gNp2MathId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
           VALUES ($1, $2, 'NP2 Math-1', 'ODD', '09:00', '10:30') RETURNING id`,
          [nonPrimary2Id, legacyMathId],
        )
      ).rows[0]!.id;
      const gNp2EngId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
           VALUES ($1, $2, 'NP2 Eng-1', 'EVEN', '14:00', '15:30') RETURNING id`,
          [nonPrimary2Id, legacyEngId],
        )
      ).rows[0]!.id;

      // 4. Seed branch-scoped TEACHER users and group_teacher_assignments across all 3 branches
      const teacherPrimaryId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO users (email, full_name, password_hash, role, branch_id)
           VALUES ('teacher.p@educore.uz', 'Teacher Primary', 'dummyhash', 'TEACHER', $1) RETURNING id`,
          [primaryBranchId],
        )
      ).rows[0]!.id;
      const teacherNp1Id = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO users (email, full_name, password_hash, role, branch_id)
           VALUES ('teacher.np1@educore.uz', 'Teacher NP1', 'dummyhash', 'TEACHER', $1) RETURNING id`,
          [nonPrimary1Id],
        )
      ).rows[0]!.id;
      const teacherNp2Id = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO users (email, full_name, password_hash, role, branch_id)
           VALUES ('teacher.np2@educore.uz', 'Teacher NP2', 'dummyhash', 'TEACHER', $1) RETURNING id`,
          [nonPrimary2Id],
        )
      ).rows[0]!.id;

      await adminPool.query(
        `INSERT INTO group_teacher_assignments (group_id, teacher_id, effective_from)
         VALUES ($1, $2, now()),
                ($3, $4, now()),
                ($5, $4, now()),
                ($6, $7, now())`,
        [
          gPrimaryMathId,
          teacherPrimaryId,
          gNp1MathActiveId,
          teacherNp1Id,
          gNp1EngActiveId,
          gNp2MathId,
          teacherNp2Id,
        ],
      );

      // 5. Seed students across all 3 branches
      const studentPrimaryId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO students (branch_id, full_name) VALUES ($1, 'Primary Student') RETURNING id`,
          [primaryBranchId],
        )
      ).rows[0]!.id;
      const studentNp1MultiId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO students (branch_id, full_name) VALUES ($1, 'NP1 MultiGroup Student') RETURNING id`,
          [nonPrimary1Id],
        )
      ).rows[0]!.id;
      const studentNp2Id = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO students (branch_id, full_name) VALUES ($1, 'NP2 Student') RETURNING id`,
          [nonPrimary2Id],
        )
      ).rows[0]!.id;

      // Active memberships:
      // - studentNp1MultiId enrolled in BOTH gNp1MathActiveId (09:00-10:30) and gNp1EngActiveId (10:30-12:00)
      // - students in primaryBranchId and nonPrimary2Id
      await adminPool.query(
        `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
         VALUES ($1, $2, $3, $4, now()),
                ($5, $6, $7, $4, now()),
                ($5, $6, $8, $9, now()),
                ($10, $11, $12, $9, now())`,
        [
          primaryBranchId,
          studentPrimaryId,
          gPrimaryMathId,
          legacyMathId,
          nonPrimary1Id,
          studentNp1MultiId,
          gNp1MathActiveId,
          gNp1EngActiveId,
          legacyEngId,
          nonPrimary2Id,
          studentNp2Id,
          gNp2EngId,
        ],
      );

      // Historical (closed) memberships:
      // - studentNp1MultiId had a closed Math membership in gNp1MathHistId (30d..10d ago, non-overlapping with active Math)
      // - studentNp2Id had a closed Math membership in gNp2MathId (25d..5d ago)
      await adminPool.query(`ALTER TABLE group_memberships DISABLE TRIGGER gm_enforce_rules`);
      await adminPool.query(
        `INSERT INTO group_memberships
           (branch_id, student_id, group_id, subject_id, effective_from, effective_to, created_at)
         VALUES ($1, $2, $3, $4, now() - interval '30 days', now() - interval '10 days', now() - interval '30 days'),
                ($5, $6, $7, $4, now() - interval '25 days', now() - interval '5 days', now() - interval '25 days')`,
        [
          nonPrimary1Id,
          studentNp1MultiId,
          gNp1MathHistId,
          legacyMathId,
          nonPrimary2Id,
          studentNp2Id,
          gNp2MathId,
        ],
      );
      await adminPool.query(`ALTER TABLE group_memberships ENABLE TRIGGER gm_enforce_rules`);

      // 6. Seed scheduled (adjacent 09:00-10:30 & 10:30-12:00) and historical (COMPLETED, CANCELLED, RESCHEDULED) lessons
      const insertLesson = async (
        groupId: string,
        dayOffset: number,
        startTime: string,
        endTime: string,
        status: 'SCHEDULED' | 'COMPLETED' | 'CANCELLED' | 'RESCHEDULED',
        rescheduledFromLessonId: string | null = null,
      ): Promise<string> => {
        const res = await adminPool.query<{ id: string }>(
          `WITH d AS (
             SELECT ((now() AT TIME ZONE 'Asia/Tashkent')::date + $2::int) AS target_date
           )
           INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at, status, rescheduled_from_lesson_id)
           SELECT $1,
                  d.target_date,
                  (d.target_date::text || ' ' || $3)::timestamp AT TIME ZONE 'Asia/Tashkent',
                  (d.target_date::text || ' ' || $4)::timestamp AT TIME ZONE 'Asia/Tashkent',
                  $5::lesson_status,
                  $6
             FROM d
           RETURNING id`,
          [groupId, dayOffset, startTime, endTime, status, rescheduledFromLessonId],
        );
        return res.rows[0]!.id;
      };

      // Adjacent scheduled lessons for studentNp1MultiId & teacherNp1Id in non-primary branch 1
      await insertLesson(gNp1MathActiveId, 2, '09:00:00', '10:30:00', 'SCHEDULED');
      await insertLesson(gNp1EngActiveId, 2, '10:30:00', '12:00:00', 'SCHEDULED');

      // Historical lessons in non-primary branch 1 (within the closed membership window 30d..10d ago)
      await insertLesson(gNp1MathHistId, -20, '14:00:00', '15:30:00', 'COMPLETED');
      await insertLesson(gNp1MathHistId, -18, '14:00:00', '15:30:00', 'CANCELLED');
      const rescheduledOriginalId = await insertLesson(gNp1MathHistId, -16, '14:00:00', '15:30:00', 'RESCHEDULED');
      await insertLesson(gNp1MathHistId, -15, '14:00:00', '15:30:00', 'COMPLETED', rescheduledOriginalId);

      // Lessons in primary branch and non-primary branch 2
      await insertLesson(gPrimaryMathId, 2, '09:00:00', '10:30:00', 'SCHEDULED');
      await insertLesson(gPrimaryEngId, -12, '11:00:00', '12:30:00', 'COMPLETED');
      await insertLesson(gNp2EngId, 2, '14:00:00', '15:30:00', 'SCHEDULED');
      await insertLesson(gNp2MathId, -14, '09:00:00', '10:30:00', 'COMPLETED');

      // Verify pre-migration that check_gm_lesson_overlaps()'s self-join (gm1 -> l1, gm2 -> l2)
      // genuinely evaluates a non-empty candidate set for studentNp1MultiId in nonPrimary1Id
      const candidatePairsRes = await adminPool.query<{ pair_count: number }>(
        `SELECT count(*)::int AS pair_count
           FROM group_memberships gm1
           JOIN lessons l1 ON l1.group_id = gm1.group_id
           JOIN group_memberships gm2
             ON gm2.student_id = gm1.student_id
            AND gm2.id <> gm1.id
           JOIN lessons l2 ON l2.group_id = gm2.group_id
          WHERE gm1.branch_id = $1
            AND gm1.student_id = $2
            AND l1.status NOT IN ('CANCELLED', 'RESCHEDULED')
            AND l2.status NOT IN ('CANCELLED', 'RESCHEDULED')
            AND l1.id <> l2.id
            AND tstzrange(l1.scheduled_start_at, l1.scheduled_end_at, '[)')
                && tstzrange(gm1.effective_from, COALESCE(gm1.effective_to, 'infinity'::timestamptz), '[)')
            AND tstzrange(l2.scheduled_start_at, l2.scheduled_end_at, '[)')
                && tstzrange(gm2.effective_from, COALESCE(gm2.effective_to, 'infinity'::timestamptz), '[)')`,
        [nonPrimary1Id, studentNp1MultiId],
      );
      expect(candidatePairsRes.rows[0]!.pair_count).toBeGreaterThan(0);

      // Snapshot memberships, lessons, and teacher assignments before migration 0004
      interface MembershipSnapshot {
        id: string;
        branch_id: string;
        student_id: string;
        group_id: string;
        subject_id: string;
        effective_from: string;
        effective_to: string | null;
        created_at: string;
      }
      interface LessonSnapshot {
        id: string;
        group_id: string;
        lesson_date: string;
        scheduled_start_at: string;
        scheduled_end_at: string;
        status: string;
        rescheduled_from_lesson_id: string | null;
        created_at: string;
      }
      interface TeacherAssignmentSnapshot {
        id: string;
        group_id: string;
        teacher_id: string;
        effective_from: string;
        effective_to: string | null;
        created_at: string;
      }

      const fetchMemberships = async (): Promise<Map<string, MembershipSnapshot>> => {
        const res = await adminPool.query<MembershipSnapshot>(
          `SELECT id, branch_id, student_id, group_id, subject_id,
                  effective_from::text AS effective_from,
                  effective_to::text AS effective_to,
                  created_at::text AS created_at
             FROM group_memberships
            ORDER BY id`,
        );
        return new Map(res.rows.map((r) => [r.id, r]));
      };
      const fetchLessons = async (): Promise<Map<string, LessonSnapshot>> => {
        const res = await adminPool.query<LessonSnapshot>(
          `SELECT id, group_id, lesson_date::text AS lesson_date,
                  scheduled_start_at::text AS scheduled_start_at,
                  scheduled_end_at::text AS scheduled_end_at,
                  status::text AS status,
                  rescheduled_from_lesson_id,
                  created_at::text AS created_at
             FROM lessons
            ORDER BY id`,
        );
        return new Map(res.rows.map((r) => [r.id, r]));
      };
      const fetchTeacherAssignments = async (): Promise<Map<string, TeacherAssignmentSnapshot>> => {
        const res = await adminPool.query<TeacherAssignmentSnapshot>(
          `SELECT id, group_id, teacher_id,
                  effective_from::text AS effective_from,
                  effective_to::text AS effective_to,
                  created_at::text AS created_at
             FROM group_teacher_assignments
            ORDER BY id`,
        );
        return new Map(res.rows.map((r) => [r.id, r]));
      };

      const beforeMemberships = await fetchMemberships();
      const beforeLessons = await fetchLessons();
      const beforeAssignments = await fetchTeacherAssignments();
      expect(beforeMemberships.size).toBe(6);
      expect(beforeLessons.size).toBe(10);
      expect(beforeAssignments.size).toBe(4);

      // 7. Apply migration 0004 and subsequent migrations
      const applied = await applyMigrations(adminDatabaseUrl);
      expect(applied).toContain('0004_phase1_branch_scoped_subjects.sql');

      // Verify groups now reference their own branch-specific subjects
      const groupSubjectRes = await adminPool.query<{
        id: string;
        branch_id: string;
        subject_id: string;
        subject_branch_id: string;
      }>(
        `SELECT g.id, g.branch_id, g.subject_id, s.branch_id AS subject_branch_id
           FROM groups g
           JOIN subjects s ON s.id = g.subject_id`,
      );
      expect(groupSubjectRes.rows.length).toBe(7);
      expect(groupSubjectRes.rows.every((g) => g.branch_id === g.subject_branch_id)).toBe(true);
      const groupSubjectMap = new Map(groupSubjectRes.rows.map((g) => [g.id, g.subject_id]));

      // Membership preservation: exact IDs, relationships, active/historical states; only subject_id updated to branch subject
      const afterMemberships = await fetchMemberships();
      expect(afterMemberships.size).toBe(beforeMemberships.size);
      expect(new Set(afterMemberships.keys())).toEqual(new Set(beforeMemberships.keys()));
      for (const [memId, before] of beforeMemberships) {
        const after = afterMemberships.get(memId)!;
        expect(after).toEqual({
          ...before,
          subject_id: groupSubjectMap.get(before.group_id)!,
        });
      }

      // Lesson preservation: all 10 lessons (SCHEDULED, COMPLETED, CANCELLED, RESCHEDULED) unchanged bit-for-bit
      const afterLessons = await fetchLessons();
      expect(afterLessons.size).toBe(beforeLessons.size);
      expect(new Set(afterLessons.keys())).toEqual(new Set(beforeLessons.keys()));
      for (const [lessonId, before] of beforeLessons) {
        expect(afterLessons.get(lessonId)).toEqual(before);
      }

      // Teacher assignment preservation: all 4 assignments unchanged bit-for-bit
      const afterAssignments = await fetchTeacherAssignments();
      expect(afterAssignments.size).toBe(beforeAssignments.size);
      expect(new Set(afterAssignments.keys())).toEqual(new Set(beforeAssignments.keys()));
      for (const [assignId, before] of beforeAssignments) {
        expect(afterAssignments.get(assignId)).toEqual(before);
      }

      // Trigger & constraint integrity
      const triggerCheck = await adminPool.query<{ tgname: string; tgenabled: string }>(
        `SELECT tgname, tgenabled
           FROM pg_trigger
          WHERE tgrelid = 'group_memberships'::regclass
            AND tgname = 'gm_check_lesson_overlaps'
            AND NOT tgisinternal`,
      );
      expect(triggerCheck.rows).toEqual([{ tgname: 'gm_check_lesson_overlaps', tgenabled: 'O' }]);

      const constraintCheck = await adminPool.query<{ conname: string; convalidated: boolean }>(
        `SELECT conname, convalidated
           FROM pg_constraint
          WHERE conname IN (
            'gm_one_group_per_subject_per_student',
            'gm_group_same_branch_subject_fk'
          )
          ORDER BY conname`,
      );
      expect(constraintCheck.rows).toEqual([
        { conname: 'gm_group_same_branch_subject_fk', convalidated: true },
        { conname: 'gm_one_group_per_subject_per_student', convalidated: true },
      ]);

      // Post-migration invalid overlap is rejected (09:30-11:00 overlaps both 09:00-10:30 and 10:30-12:00)
      const np1PhysicsId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO subjects (branch_id, name) VALUES ($1, 'Fizika PostMig') RETURNING id`,
          [nonPrimary1Id],
        )
      ).rows[0]!.id;
      const conflictingGroupId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
           VALUES ($1, $2, 'NP1 Physics Conflict', 'ODD', '09:30', '11:00') RETURNING id`,
          [nonPrimary1Id, np1PhysicsId],
        )
      ).rows[0]!.id;
      await insertLesson(conflictingGroupId, 2, '09:30:00', '11:00:00', 'SCHEDULED');

      await expect(
        adminPool.query(
          `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
           VALUES ($1, $2, $3, $4, now())`,
          [nonPrimary1Id, studentNp1MultiId, conflictingGroupId, np1PhysicsId],
        ),
      ).rejects.toMatchObject({
        code: '23P01',
        message: expect.stringMatching(/STUDENT_LESSON_OVERLAP/i),
      });

      // Post-migration same-subject exclusion remains enforced on the split subject ID
      const np1MathSubjectId = groupSubjectMap.get(gNp1MathActiveId)!;
      const secondMathGroupId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
           VALUES ($1, $2, 'NP1 Math Duplicate Subject', 'EVEN', '16:00', '17:30') RETURNING id`,
          [nonPrimary1Id, np1MathSubjectId],
        )
      ).rows[0]!.id;

      await expect(
        adminPool.query(
          `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
           VALUES ($1, $2, $3, $4, now())`,
          [nonPrimary1Id, studentNp1MultiId, secondMathGroupId, np1MathSubjectId],
        ),
      ).rejects.toMatchObject({
        code: '23P01',
        constraint: 'gm_one_group_per_subject_per_student',
      });

      // Valid adjacent lesson (12:00-13:30 back-to-back with 10:30-12:00) continues to be accepted
      const adjacentGroupId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
           VALUES ($1, $2, 'NP1 Physics Adjacent', 'ODD', '12:00', '13:30') RETURNING id`,
          [nonPrimary1Id, np1PhysicsId],
        )
      ).rows[0]!.id;
      await insertLesson(adjacentGroupId, 2, '12:00:00', '13:30:00', 'SCHEDULED');

      const adjacentMemRes = await adminPool.query<{ id: string }>(
        `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
         VALUES ($1, $2, $3, $4, now()) RETURNING id`,
        [nonPrimary1Id, studentNp1MultiId, adjacentGroupId, np1PhysicsId],
      );
      expect(adjacentMemRes.rowCount).toBe(1);
    });
  });

  it('C1.2d regression: migration 0004 enforces post-split subject, group, and membership schema integrity across 3+ branches', async () => {
    await withTempPgAtMigration('0003_phase1_rbac_and_teacher_branch.sql', async ({ adminPool, adminDatabaseUrl }) => {
      // 1. Seed 3 independent branches
      const insertedBranches = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO branches (name)
           VALUES ('Integrity B1'), ('Integrity B2'), ('Integrity B3')
           RETURNING id`,
        )
      ).rows;
      const sortedBranches = (
        await adminPool.query<{ id: string }>(
          `SELECT id FROM branches WHERE id = ANY($1::uuid[]) ORDER BY id ASC`,
          [insertedBranches.map((r) => r.id)],
        )
      ).rows;
      const branches = sortedBranches.map((r) => r.id);
      expect(branches.length).toBe(3);

      // 2. Seed 2 shared legacy subjects across all 3 branches
      const legacyMathId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO subjects (name) VALUES ('Matematika Integrity') RETURNING id`,
        )
      ).rows[0]!.id;
      const legacyHistId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO subjects (name) VALUES ('Tarix Integrity') RETURNING id`,
        )
      ).rows[0]!.id;

      // 3. Seed groups (both subjects in all 3 branches) and 1 student per branch
      const mathGroupByBranch = new Map<string, string>();
      const histGroupByBranch = new Map<string, string>();
      const studentByBranch = new Map<string, string>();

      for (let i = 0; i < branches.length; i++) {
        const branchId = branches[i]!;
        const mathGroupId = (
          await adminPool.query<{ id: string }>(
            `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
             VALUES ($1, $2, $3, 'ODD', '09:00', '10:30') RETURNING id`,
            [branchId, legacyMathId, `Math Integrity B${i + 1}`],
          )
        ).rows[0]!.id;
        mathGroupByBranch.set(branchId, mathGroupId);

        const histGroupId = (
          await adminPool.query<{ id: string }>(
            `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
             VALUES ($1, $2, $3, 'EVEN', '14:00', '15:30') RETURNING id`,
            [branchId, legacyHistId, `Hist Integrity B${i + 1}`],
          )
        ).rows[0]!.id;
        histGroupByBranch.set(branchId, histGroupId);

        const studentId = (
          await adminPool.query<{ id: string }>(
            `INSERT INTO students (branch_id, full_name) VALUES ($1, $2) RETURNING id`,
            [branchId, `Integrity Student B${i + 1}`],
          )
        ).rows[0]!.id;
        studentByBranch.set(branchId, studentId);

        // Active Math membership in every branch
        await adminPool.query(
          `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
           VALUES ($1, $2, $3, $4, now())`,
          [branchId, studentId, mathGroupId, legacyMathId],
        );
      }

      // Historical (closed) History memberships across all 3 branches
      await adminPool.query(`ALTER TABLE group_memberships DISABLE TRIGGER gm_enforce_rules`);
      for (let i = 0; i < branches.length; i++) {
        const branchId = branches[i]!;
        await adminPool.query(
          `INSERT INTO group_memberships
             (branch_id, student_id, group_id, subject_id, effective_from, effective_to, created_at)
           VALUES ($1, $2, $3, $4, now() - interval '30 days', now() - interval '10 days', now() - interval '30 days')`,
          [branchId, studentByBranch.get(branchId)!, histGroupByBranch.get(branchId)!, legacyHistId],
        );
      }
      await adminPool.query(`ALTER TABLE group_memberships ENABLE TRIGGER gm_enforce_rules`);

      interface MembershipSnapshot {
        id: string;
        branch_id: string;
        student_id: string;
        group_id: string;
        subject_id: string;
        effective_from: string;
        effective_to: string | null;
        created_at: string;
      }

      const fetchMemberships = async (): Promise<Map<string, MembershipSnapshot>> => {
        const res = await adminPool.query<MembershipSnapshot>(
          `SELECT id, branch_id, student_id, group_id, subject_id,
                  effective_from::text AS effective_from,
                  effective_to::text AS effective_to,
                  created_at::text AS created_at
             FROM group_memberships
            ORDER BY id`,
        );
        return new Map(res.rows.map((r) => [r.id, r]));
      };

      const beforeMemberships = await fetchMemberships();
      expect(beforeMemberships.size).toBe(6);

      // 4. Execute migration 0004 and subsequent migrations
      const applied = await applyMigrations(adminDatabaseUrl);
      expect(applied).toContain('0004_phase1_branch_scoped_subjects.sql');

      // Map split subjects per branch
      const subjectsRes = await adminPool.query<{ id: string; branch_id: string; name: string }>(
        `SELECT id, branch_id, name FROM subjects`,
      );
      expect(subjectsRes.rows.length).toBe(6);
      const mathSubjectByBranch = new Map<string, string>();
      const histSubjectByBranch = new Map<string, string>();
      for (const s of subjectsRes.rows) {
        if (s.name === 'Matematika Integrity') mathSubjectByBranch.set(s.branch_id, s.id);
        if (s.name === 'Tarix Integrity') histSubjectByBranch.set(s.branch_id, s.id);
      }

      // ============================================================
      // A. Subject ownership: catalog metadata + behavioral checks
      // ============================================================

      // subjects.branch_id NOT NULL (catalog + 23502 behavioral check)
      const colNullability = await adminPool.query<{ is_nullable: string }>(
        `SELECT is_nullable
           FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'subjects'
            AND column_name = 'branch_id'`,
      );
      expect(colNullability.rows).toEqual([{ is_nullable: 'NO' }]);

      await expect(
        adminPool.query(`INSERT INTO subjects (branch_id, name) VALUES (NULL, 'Null Branch Subject')`),
      ).rejects.toMatchObject({ code: '23502', column: 'branch_id' });

      // Legacy subjects_name_key removed; new unique constraints validated
      const legacyKeyCheck = await adminPool.query<{ conname: string }>(
        `SELECT conname FROM pg_constraint WHERE conname = 'subjects_name_key'`,
      );
      expect(legacyKeyCheck.rowCount).toBe(0);

      const subjectConstraints = await adminPool.query<{ conname: string; convalidated: boolean }>(
        `SELECT conname, convalidated
           FROM pg_constraint
          WHERE conname IN ('subjects_branch_name_unique', 'subjects_branch_id_unique')
          ORDER BY conname`,
      );
      expect(subjectConstraints.rows).toEqual([
        { conname: 'subjects_branch_id_unique', convalidated: true },
        { conname: 'subjects_branch_name_unique', convalidated: true },
      ]);

      // idx_subjects_branch_id exists
      const idxCheck = await adminPool.query<{ indexname: string }>(
        `SELECT indexname
           FROM pg_indexes
          WHERE schemaname = 'public'
            AND tablename = 'subjects'
            AND indexname = 'idx_subjects_branch_id'`,
      );
      expect(idxCheck.rows).toEqual([{ indexname: 'idx_subjects_branch_id' }]);

      // subjects_immutable_branch and subjects_no_delete triggers enabled
      const subjectTriggers = await adminPool.query<{ tgname: string; tgenabled: string }>(
        `SELECT tgname, tgenabled
           FROM pg_trigger
          WHERE tgrelid = 'subjects'::regclass
            AND tgname IN ('subjects_immutable_branch', 'subjects_no_delete')
            AND NOT tgisinternal
          ORDER BY tgname`,
      );
      expect(subjectTriggers.rows).toEqual([
        { tgname: 'subjects_immutable_branch', tgenabled: 'O' },
        { tgname: 'subjects_no_delete', tgenabled: 'O' },
      ]);

      // Behavioral checks across ALL 3 branches
      for (let i = 0; i < branches.length; i++) {
        const branchId = branches[i]!;
        const otherBranchId = branches[(i + 1) % branches.length]!;
        const branchMathSubjectId = mathSubjectByBranch.get(branchId)!;

        // Subject branch ownership cannot be changed (55000)
        await expect(
          adminPool.query(`UPDATE subjects SET branch_id = $1 WHERE id = $2`, [
            otherBranchId,
            branchMathSubjectId,
          ]),
        ).rejects.toMatchObject({
          code: '55000',
          message: expect.stringMatching(/subjects\.branch_id is immutable/i),
        });

        // Subject deletion is rejected (55000)
        await expect(
          adminPool.query(`DELETE FROM subjects WHERE id = $1`, [branchMathSubjectId]),
        ).rejects.toMatchObject({
          code: '55000',
          message: expect.stringMatching(/DELETE is prohibited on subjects/i),
        });

        // Duplicate subject name within the same branch is rejected (23505)
        await expect(
          adminPool.query(`INSERT INTO subjects (branch_id, name) VALUES ($1, 'Matematika Integrity')`, [
            branchId,
          ]),
        ).rejects.toMatchObject({
          code: '23505',
          constraint: 'subjects_branch_name_unique',
        });

        // Identical subject name across different branches is permitted
        const sharedNameRes = await adminPool.query<{ id: string; branch_id: string }>(
          `INSERT INTO subjects (branch_id, name) VALUES ($1, 'Informatika Shared') RETURNING id, branch_id`,
          [branchId],
        );
        expect(sharedNameRes.rows[0]!.branch_id).toBe(branchId);
      }

      // ============================================================
      // B. Group integrity: catalog metadata + behavioral checks
      // ============================================================

      const groupTriggers = await adminPool.query<{ tgname: string; tgenabled: string }>(
        `SELECT tgname, tgenabled
           FROM pg_trigger
          WHERE tgrelid = 'groups'::regclass
            AND tgname IN ('groups_immutable_fields', 'groups_no_delete')
            AND NOT tgisinternal
          ORDER BY tgname`,
      );
      expect(groupTriggers.rows).toEqual([
        { tgname: 'groups_immutable_fields', tgenabled: 'O' },
        { tgname: 'groups_no_delete', tgenabled: 'O' },
      ]);

      const groupFkCheck = await adminPool.query<{ conname: string; convalidated: boolean }>(
        `SELECT conname, convalidated
           FROM pg_constraint
          WHERE conname = 'groups_same_branch_subject_fk'`,
      );
      expect(groupFkCheck.rows).toEqual([
        { conname: 'groups_same_branch_subject_fk', convalidated: true },
      ]);

      const newSameBranchMathGroupByBranch = new Map<string, string>();
      for (let i = 0; i < branches.length; i++) {
        const branchId = branches[i]!;
        const otherBranchId = branches[(i + 1) % branches.length]!;
        const groupId = mathGroupByBranch.get(branchId)!;
        const ownMathSubjectId = mathSubjectByBranch.get(branchId)!;
        const ownHistSubjectId = histSubjectByBranch.get(branchId)!;

        // Group deletion is rejected (55000)
        await expect(
          adminPool.query(`DELETE FROM groups WHERE id = $1`, [groupId]),
        ).rejects.toMatchObject({
          code: '55000',
          message: expect.stringMatching(/DELETE is prohibited on groups/i),
        });

        // Group subject_id mutation is rejected (55000)
        await expect(
          adminPool.query(`UPDATE groups SET subject_id = $1 WHERE id = $2`, [
            ownHistSubjectId,
            groupId,
          ]),
        ).rejects.toMatchObject({
          code: '55000',
          message: expect.stringMatching(/groups\.subject_id is immutable/i),
        });

        // Group branch_id mutation is rejected (55000)
        await expect(
          adminPool.query(`UPDATE groups SET branch_id = $1 WHERE id = $2`, [
            otherBranchId,
            groupId,
          ]),
        ).rejects.toMatchObject({
          code: '55000',
          message: expect.stringMatching(/groups\.branch_id is immutable/i),
        });

        // Cross-branch group/subject creation is rejected against every other branch (23503)
        for (let j = 0; j < branches.length; j++) {
          if (i === j) continue;
          const foreignBranchId = branches[j]!;
          const foreignSubjectId = mathSubjectByBranch.get(foreignBranchId)!;
          await expect(
            adminPool.query(
              `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
               VALUES ($1, $2, 'Cross-Branch Group', 'ODD', '11:00', '12:30')`,
              [branchId, foreignSubjectId],
            ),
          ).rejects.toMatchObject({
            code: '23503',
            constraint: 'groups_same_branch_subject_fk',
          });
        }

        // Valid same-branch group creation remains possible
        const createdGroup = (
          await adminPool.query<{ id: string; branch_id: string; subject_id: string }>(
            `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
             VALUES ($1, $2, $3, 'EVEN', '16:00', '17:30')
             RETURNING id, branch_id, subject_id`,
            [branchId, ownMathSubjectId, `Math Integrity B${i + 1}-2`],
          )
        ).rows[0]!;
        expect(createdGroup.branch_id).toBe(branchId);
        expect(createdGroup.subject_id).toBe(ownMathSubjectId);
        newSameBranchMathGroupByBranch.set(branchId, createdGroup.id);
      }

      // ============================================================
      // C. Membership integrity: catalog + 3-branch behavioral checks
      // ============================================================

      const membershipConstraints = await adminPool.query<{ conname: string; convalidated: boolean }>(
        `SELECT conname, convalidated
           FROM pg_constraint
          WHERE conname IN (
            'gm_one_group_per_subject_per_student',
            'gm_group_same_branch_subject_fk'
          )
          ORDER BY conname`,
      );
      expect(membershipConstraints.rows).toEqual([
        { conname: 'gm_group_same_branch_subject_fk', convalidated: true },
        { conname: 'gm_one_group_per_subject_per_student', convalidated: true },
      ]);

      // Existing active and historical memberships across all 3 branches remain intact
      const afterMemberships = await fetchMemberships();
      expect(afterMemberships.size).toBe(beforeMemberships.size);
      expect(new Set(afterMemberships.keys())).toEqual(new Set(beforeMemberships.keys()));
      for (const [memId, before] of beforeMemberships) {
        const after = afterMemberships.get(memId)!;
        const expectedSubjectId =
          before.group_id === mathGroupByBranch.get(before.branch_id)
            ? mathSubjectByBranch.get(before.branch_id)!
            : histSubjectByBranch.get(before.branch_id)!;
        expect(after).toEqual({ ...before, subject_id: expectedSubjectId });
      }

      for (let i = 0; i < branches.length; i++) {
        const branchId = branches[i]!;
        const otherBranchId = branches[(i + 1) % branches.length]!;
        const studentId = studentByBranch.get(branchId)!;
        const ownMathSubjectId = mathSubjectByBranch.get(branchId)!;
        const secondOwnMathGroupId = newSameBranchMathGroupByBranch.get(branchId)!;
        const foreignMathSubjectId = mathSubjectByBranch.get(otherBranchId)!;
        const foreignMathGroupId = mathGroupByBranch.get(otherBranchId)!;

        // Duplicate same-subject active membership is rejected on the split subject (23P01)
        await expect(
          adminPool.query(
            `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
             VALUES ($1, $2, $3, $4, now())`,
            [branchId, studentId, secondOwnMathGroupId, ownMathSubjectId],
          ),
        ).rejects.toMatchObject({
          code: '23P01',
          constraint: 'gm_one_group_per_subject_per_student',
        });

        // Cross-branch subject_id on membership is rejected (23503)
        await expect(
          adminPool.query(
            `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
             VALUES ($1, $2, $3, $4, now())`,
            [branchId, studentId, secondOwnMathGroupId, foreignMathSubjectId],
          ),
        ).rejects.toMatchObject({
          code: '23503',
          constraint: 'gm_group_same_branch_subject_fk',
        });

        // Cross-branch group/student membership is rejected (23503)
        await expect(
          adminPool.query(
            `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
             VALUES ($1, $2, $3, $4, now())`,
            [otherBranchId, studentId, foreignMathGroupId, foreignMathSubjectId],
          ),
        ).rejects.toMatchObject({
          code: '23503',
          constraint: 'gm_student_same_branch_fk',
        });
      }
    });
  });

  it('C1.3 regression: migration 0004 preserves existing scheduled lessons during subject branch split and keeps overlap protections active', async () => {
    await withTempPgAtMigration('0003_phase1_rbac_and_teacher_branch.sql', async ({ adminPool, adminDatabaseUrl }) => {
      // Seed 2 branches deterministically ordered by UUID so nonPrimaryBranchId is split by 0004
      const insertedBranches = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO branches (name)
           VALUES ('Chilonzor Lessons'), ('Yunusobod Lessons')
           RETURNING id`,
        )
      ).rows;
      const sortedBranches = (
        await adminPool.query<{ id: string }>(
          `SELECT id FROM branches WHERE id = ANY($1::uuid[]) ORDER BY id ASC`,
          [insertedBranches.map((r) => r.id)],
        )
      ).rows;
      const primaryBranchId = sortedBranches[0]!.id;
      const nonPrimaryBranchId = sortedBranches[1]!.id;

      // One legacy global subject shared across both branches
      const legacySubjectId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO subjects (name) VALUES ('Ingliz tili') RETURNING id`,
        )
      ).rows[0]!.id;

      // Groups in both branches
      const gPrimaryId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
           VALUES ($1, $2, 'English Primary-1', 'ODD', '09:00', '10:30') RETURNING id`,
          [primaryBranchId, legacySubjectId],
        )
      ).rows[0]!.id;

      const gNonPrimaryId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
           VALUES ($1, $2, 'English Split-1', 'ODD', '09:00', '10:30') RETURNING id`,
          [nonPrimaryBranchId, legacySubjectId],
        )
      ).rows[0]!.id;

      // Students and valid memberships in both branches (all production triggers active)
      const studentPrimaryId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO students (branch_id, full_name) VALUES ($1, 'Kamola Primary') RETURNING id`,
          [primaryBranchId],
        )
      ).rows[0]!.id;

      const studentNonPrimaryId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO students (branch_id, full_name) VALUES ($1, 'Bekzod Split') RETURNING id`,
          [nonPrimaryBranchId],
        )
      ).rows[0]!.id;

      await adminPool.query(
        `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
         VALUES ($1, $2, $3, $4, now())`,
        [primaryBranchId, studentPrimaryId, gPrimaryId, legacySubjectId],
      );

      await adminPool.query(
        `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
         VALUES ($1, $2, $3, $4, now())`,
        [nonPrimaryBranchId, studentNonPrimaryId, gNonPrimaryId, legacySubjectId],
      );

      // Pre-existing scheduled lessons referencing both groups (Asia/Tashkent dates & timestamps)
      const insertLesson = async (groupId: string, dayOffset: number, startTime: string, endTime: string) => {
        await adminPool.query(
          `WITH d AS (
             SELECT ((now() AT TIME ZONE 'Asia/Tashkent')::date + $2::int) AS target_date
           )
           INSERT INTO lessons (group_id, lesson_date, scheduled_start_at, scheduled_end_at, status)
           SELECT $1,
                  d.target_date,
                  (d.target_date::text || ' ' || $3)::timestamp AT TIME ZONE 'Asia/Tashkent',
                  (d.target_date::text || ' ' || $4)::timestamp AT TIME ZONE 'Asia/Tashkent',
                  'SCHEDULED'
             FROM d`,
          [groupId, dayOffset, startTime, endTime],
        );
      };

      await insertLesson(gPrimaryId, 1, '09:00:00', '10:30:00');
      await insertLesson(gNonPrimaryId, 1, '09:00:00', '10:30:00');
      await insertLesson(gNonPrimaryId, 3, '09:00:00', '10:30:00');

      interface LessonSnapshot {
        id: string;
        group_id: string;
        lesson_date: string;
        scheduled_start_at: string;
        scheduled_end_at: string;
        status: string;
        created_at: string;
      }

      interface MembershipSnapshot {
        id: string;
        branch_id: string;
        student_id: string;
        group_id: string;
        subject_id: string;
        effective_from: string;
        effective_to: string | null;
        created_at: string;
      }

      const fetchLessons = async (): Promise<Map<string, LessonSnapshot>> => {
        const res = await adminPool.query<LessonSnapshot>(
          `SELECT id,
                  group_id,
                  lesson_date::text AS lesson_date,
                  scheduled_start_at::text AS scheduled_start_at,
                  scheduled_end_at::text AS scheduled_end_at,
                  status::text AS status,
                  created_at::text AS created_at
             FROM lessons
            ORDER BY id`,
        );
        return new Map(res.rows.map((r) => [r.id, r]));
      };

      const fetchMemberships = async (): Promise<Map<string, MembershipSnapshot>> => {
        const res = await adminPool.query<MembershipSnapshot>(
          `SELECT id,
                  branch_id,
                  student_id,
                  group_id,
                  subject_id,
                  effective_from::text AS effective_from,
                  effective_to::text AS effective_to,
                  created_at::text AS created_at
             FROM group_memberships
            ORDER BY id`,
        );
        return new Map(res.rows.map((r) => [r.id, r]));
      };

      const beforeLessons = await fetchLessons();
      const beforeMemberships = await fetchMemberships();
      expect(beforeLessons.size).toBe(3);
      expect(beforeMemberships.size).toBe(2);

      // Run migration 0004 and subsequent migrations
      const applied = await applyMigrations(adminDatabaseUrl);
      expect(applied).toContain('0004_phase1_branch_scoped_subjects.sql');

      // Verify subject split occurred cleanly
      const subjectsRes = await adminPool.query<{ id: string; branch_id: string }>(
        `SELECT id, branch_id FROM subjects WHERE name = 'Ingliz tili'`,
      );
      expect(subjectsRes.rows.length).toBe(2);
      const primarySubjectId = subjectsRes.rows.find((s) => s.branch_id === primaryBranchId)!.id;
      const nonPrimarySubjectId = subjectsRes.rows.find((s) => s.branch_id === nonPrimaryBranchId)!.id;
      expect(primarySubjectId).toBe(legacySubjectId);
      expect(nonPrimarySubjectId).not.toBe(legacySubjectId);

      // Verify groups preserved IDs and branch ownership and point to their branch-specific subject
      const groupsRes = await adminPool.query<{ id: string; branch_id: string; subject_id: string }>(
        `SELECT id, branch_id, subject_id FROM groups`,
      );
      expect(groupsRes.rows.length).toBe(2);
      expect(groupsRes.rows.find((g) => g.id === gPrimaryId)).toEqual({
        id: gPrimaryId,
        branch_id: primaryBranchId,
        subject_id: primarySubjectId,
      });
      expect(groupsRes.rows.find((g) => g.id === gNonPrimaryId)).toEqual({
        id: gNonPrimaryId,
        branch_id: nonPrimaryBranchId,
        subject_id: nonPrimarySubjectId,
      });

      // Verify all lessons preserved exact IDs, group_id, timestamps, and status with no loss or duplication
      const afterLessons = await fetchLessons();
      expect(afterLessons.size).toBe(beforeLessons.size);
      expect(new Set(afterLessons.keys())).toEqual(new Set(beforeLessons.keys()));
      for (const [lessonId, before] of beforeLessons) {
        expect(afterLessons.get(lessonId)).toEqual(before);
      }

      // Verify all memberships remained intact with updated branch-specific subject_id
      const afterMemberships = await fetchMemberships();
      expect(afterMemberships.size).toBe(beforeMemberships.size);
      expect(new Set(afterMemberships.keys())).toEqual(new Set(beforeMemberships.keys()));
      for (const [memId, before] of beforeMemberships) {
        const after = afterMemberships.get(memId)!;
        const expectedSubjectId =
          before.branch_id === primaryBranchId ? primarySubjectId : nonPrimarySubjectId;
        expect(after).toEqual({ ...before, subject_id: expectedSubjectId });
      }

      // Verify gm_check_lesson_overlaps trigger remains enabled
      const triggerCheck = await adminPool.query<{ tgname: string; tgenabled: string }>(
        `SELECT tgname, tgenabled
           FROM pg_trigger
          WHERE tgrelid = 'group_memberships'::regclass
            AND tgname = 'gm_check_lesson_overlaps'
            AND NOT tgisinternal`,
      );
      expect(triggerCheck.rows).toEqual([{ tgname: 'gm_check_lesson_overlaps', tgenabled: 'O' }]);

      // Verify lesson-overlap protection continues working after migration
      const otherSubjectId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO subjects (branch_id, name) VALUES ($1, 'Tarix') RETURNING id`,
          [nonPrimaryBranchId],
        )
      ).rows[0]!.id;

      const conflictingGroupId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
           VALUES ($1, $2, 'Tarix Conflict-1', 'ODD', '09:00', '10:30') RETURNING id`,
          [nonPrimaryBranchId, otherSubjectId],
        )
      ).rows[0]!.id;

      await insertLesson(conflictingGroupId, 1, '09:00:00', '10:30:00');

      await expect(
        adminPool.query(
          `INSERT INTO group_memberships (branch_id, student_id, group_id, subject_id, effective_from)
           VALUES ($1, $2, $3, $4, now())`,
          [nonPrimaryBranchId, studentNonPrimaryId, conflictingGroupId, otherSubjectId],
        ),
      ).rejects.toMatchObject({ code: '23P01', message: expect.stringMatching(/STUDENT_LESSON_OVERLAP/i) });
    });
  });

  it('C1.4 regression: groups_immutable_fields and groups_same_branch_subject_fk remain active after migration 0004 subject split', async () => {
    await withTempPgAtMigration('0003_phase1_rbac_and_teacher_branch.sql', async ({ adminPool, adminDatabaseUrl }) => {
      // Seed 2 branches deterministically ordered by UUID so nonPrimaryBranchId undergoes subject split
      const insertedBranches = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO branches (name)
           VALUES ('Chilonzor GroupFK'), ('Yunusobod GroupFK')
           RETURNING id`,
        )
      ).rows;
      const sortedBranches = (
        await adminPool.query<{ id: string }>(
          `SELECT id FROM branches WHERE id = ANY($1::uuid[]) ORDER BY id ASC`,
          [insertedBranches.map((r) => r.id)],
        )
      ).rows;
      const primaryBranchId = sortedBranches[0]!.id;
      const nonPrimaryBranchId = sortedBranches[1]!.id;

      // One shared legacy subject referenced by groups in both branches
      const legacySubjectId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO subjects (name) VALUES ('Biologiya') RETURNING id`,
        )
      ).rows[0]!.id;

      const gPrimaryId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
           VALUES ($1, $2, 'Bio Primary-1', 'ODD', '09:00', '10:30') RETURNING id`,
          [primaryBranchId, legacySubjectId],
        )
      ).rows[0]!.id;

      const gNonPrimaryId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
           VALUES ($1, $2, 'Bio Split-1', 'EVEN', '14:00', '15:30') RETURNING id`,
          [nonPrimaryBranchId, legacySubjectId],
        )
      ).rows[0]!.id;

      // Execute migration 0004 and subsequent migrations
      const applied = await applyMigrations(adminDatabaseUrl);
      expect(applied).toContain('0004_phase1_branch_scoped_subjects.sql');

      // Confirm subject split executed cleanly
      const subjectsRes = await adminPool.query<{ id: string; branch_id: string }>(
        `SELECT id, branch_id FROM subjects WHERE name = 'Biologiya'`,
      );
      expect(subjectsRes.rows.length).toBe(2);
      const primarySubjectId = subjectsRes.rows.find((s) => s.branch_id === primaryBranchId)!.id;
      const nonPrimarySubjectId = subjectsRes.rows.find((s) => s.branch_id === nonPrimaryBranchId)!.id;
      expect(primarySubjectId).toBe(legacySubjectId);
      expect(nonPrimarySubjectId).not.toBe(legacySubjectId);

      // 4. Verify constraint & trigger metadata state in PostgreSQL catalogs
      const triggerCheck = await adminPool.query<{ tgname: string; tgenabled: string }>(
        `SELECT tgname, tgenabled
           FROM pg_trigger
          WHERE tgrelid = 'groups'::regclass
            AND tgname = 'groups_immutable_fields'
            AND NOT tgisinternal`,
      );
      expect(triggerCheck.rows).toEqual([{ tgname: 'groups_immutable_fields', tgenabled: 'O' }]);

      const fkCheck = await adminPool.query<{ conname: string; convalidated: boolean }>(
        `SELECT conname, convalidated
           FROM pg_constraint
          WHERE conname = 'groups_same_branch_subject_fk'`,
      );
      expect(fkCheck.rows).toEqual([
        { conname: 'groups_same_branch_subject_fk', convalidated: true },
      ]);

      // 1. groups_immutable_fields rejects updating subject_id (even to another same-branch subject) and branch_id
      const secondNonPrimarySubjectId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO subjects (branch_id, name) VALUES ($1, 'Geografiya') RETURNING id`,
          [nonPrimaryBranchId],
        )
      ).rows[0]!.id;

      await expect(
        adminPool.query(`UPDATE groups SET subject_id = $1 WHERE id = $2`, [
          secondNonPrimarySubjectId,
          gNonPrimaryId,
        ]),
      ).rejects.toMatchObject({
        code: '55000',
        message: expect.stringMatching(/groups\.subject_id is immutable/i),
      });

      await expect(
        adminPool.query(`UPDATE groups SET branch_id = $1 WHERE id = $2`, [
          primaryBranchId,
          gNonPrimaryId,
        ]),
      ).rejects.toMatchObject({
        code: '55000',
        message: expect.stringMatching(/groups\.branch_id is immutable/i),
      });

      // 2. groups_same_branch_subject_fk rejects cross-branch group creation in both directions
      await expect(
        adminPool.query(
          `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
           VALUES ($1, $2, 'Cross-Branch A->B', 'ODD', '11:00', '12:30')`,
          [primaryBranchId, nonPrimarySubjectId],
        ),
      ).rejects.toMatchObject({ code: '23503', constraint: 'groups_same_branch_subject_fk' });

      await expect(
        adminPool.query(
          `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
           VALUES ($1, $2, 'Cross-Branch B->A', 'EVEN', '11:00', '12:30')`,
          [nonPrimaryBranchId, primarySubjectId],
        ),
      ).rejects.toMatchObject({ code: '23503', constraint: 'groups_same_branch_subject_fk' });

      // 3. Valid same-branch group creation and mutable-field updates continue to work
      const validNewGroup = (
        await adminPool.query<{ id: string; branch_id: string; subject_id: string }>(
          `INSERT INTO groups (branch_id, subject_id, name, schedule_days, start_time, end_time)
           VALUES ($1, $2, 'Bio Split-2', 'ODD', '16:00', '17:30')
           RETURNING id, branch_id, subject_id`,
          [nonPrimaryBranchId, nonPrimarySubjectId],
        )
      ).rows[0]!;
      expect(validNewGroup.branch_id).toBe(nonPrimaryBranchId);
      expect(validNewGroup.subject_id).toBe(nonPrimarySubjectId);

      const renamed = (
        await adminPool.query<{ id: string; name: string }>(
          `UPDATE groups SET name = 'Bio Primary-1 Updated' WHERE id = $1 RETURNING id, name`,
          [gPrimaryId],
        )
      ).rows[0]!;
      expect(renamed).toEqual({ id: gPrimaryId, name: 'Bio Primary-1 Updated' });
    });
  });

  it('H1 upgrade: migration 0008 applies cleanly onto a database migrated through 0007', async () => {
    await withTempPgAtMigration('0007_phase1_last_system_admin_guard.sql', async ({ adminPool, adminDatabaseUrl }) => {
      const applied = await applyMigrations(adminDatabaseUrl);
      expect(applied).toContain('0008_phase1_gta_update_lock_order.sql');

      const fnDefs = await adminPool.query<{ proname: string; prosrc: string }>(
        `SELECT proname, prosrc
           FROM pg_proc
          WHERE proname IN ('enforce_gta_rules', 'check_gta_lesson_overlaps')`,
      );
      const byName = new Map(fnDefs.rows.map((r) => [r.proname, r.prosrc]));
      expect(byName.get('enforce_gta_rules')).toContain(
        'pg_advisory_xact_lock(1003, hashtext(OLD.group_id::text))',
      );
      expect(byName.get('check_gta_lesson_overlaps')).toContain("IF TG_OP = 'UPDATE'");
    });
  });

  it('Migration 0009 upgrade: applies cleanly onto 0008, updates triggers/functions, and grants EXECUTE to educore_app', async () => {
    await withTempPgAtMigration('0008_phase1_gta_update_lock_order.sql', async ({ adminPool, adminDatabaseUrl }) => {
      const appRole = 'educore_app';
      await adminPool.query(
        `CREATE ROLE "${appRole}" LOGIN PASSWORD 'TempUpgradePass123!' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`,
      );

      const applied = await applyMigrations(adminDatabaseUrl, appRole);
      expect(applied).toContain('0009_phase1_lesson_gm_concurrency.sql');

      // Verify lessons_enforce_rules trigger fires on BEFORE INSERT OR UPDATE and is enabled
      const triggerRes = await adminPool.query<{ tgenabled: string; tgdef: string }>(
        `SELECT tgenabled, pg_get_triggerdef(oid) AS tgdef
           FROM pg_trigger
          WHERE tgrelid = 'lessons'::regclass
            AND tgname = 'lessons_enforce_rules'
            AND NOT tgisinternal`,
      );
      expect(triggerRes.rows.length).toBe(1);
      expect(triggerRes.rows[0]!.tgenabled).toBe('O');
      expect(triggerRes.rows[0]!.tgdef).toMatch(/BEFORE INSERT OR UPDATE ON public\.lessons/i);

      // Verify all updated functions and SECURITY INVOKER + fixed search_path on lock_group_lesson_batch
      const fnRes = await adminPool.query<{
        proname: string;
        prosrc: string;
        prosecdef: boolean;
        proconfig: string[] | null;
      }>(
        `SELECT proname, prosrc, prosecdef, proconfig
           FROM pg_proc
          WHERE proname IN (
            'enforce_lesson_rules',
            'check_lesson_overlaps',
            'enforce_gm_rules',
            'check_gm_lesson_overlaps',
            'lock_group_lesson_batch'
          )`,
      );
      const byName = new Map(fnRes.rows.map((r) => [r.proname, r]));
      expect(byName.get('enforce_lesson_rules')?.prosrc).toContain(
        'pg_advisory_xact_lock(1003, hashtext(NEW.group_id::text))',
      );
      expect(byName.get('check_lesson_overlaps')?.prosrc).toContain(
        'pg_advisory_xact_lock(1003, hashtext(NEW.group_id::text))',
      );
      expect(byName.get('enforce_gm_rules')?.prosrc).toContain(
        'pg_advisory_xact_lock(1003, hashtext(NEW.group_id::text))',
      );
      expect(byName.get('check_gm_lesson_overlaps')?.prosrc).toContain("IF TG_OP = 'UPDATE'");

      const batchFn = byName.get('lock_group_lesson_batch');
      expect(batchFn).toBeDefined();
      expect(batchFn!.prosecdef).toBe(false);
      expect(batchFn!.proconfig).toContain('search_path=public, pg_temp');

      // Verify explicit EXECUTE grant to educore_app
      const privRes = await adminPool.query<{ can_exec: boolean }>(
        `SELECT has_function_privilege(
           $1,
           'public.lock_group_lesson_batch(uuid, timestamptz, timestamptz)',
           'EXECUTE'
         ) AS can_exec`,
        [appRole],
      );
      expect(privRes.rows[0]?.can_exec).toBe(true);
    });
  });

  it('Migration 0010 upgrade: revokes PUBLIC EXECUTE on lock_group_lesson_batch while preserving educore_app and owner EXECUTE', async () => {
    await withTempPgAtMigration('0009_phase1_lesson_gm_concurrency.sql', async ({ adminPool, adminDatabaseUrl }) => {
      const appRole = 'educore_app';
      const probeRole = 'unpriv_probe';
      await adminPool.query(
        `CREATE ROLE "${appRole}" LOGIN PASSWORD 'TempUpgradePass123!' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`,
      );
      await adminPool.query(
        `CREATE ROLE "${probeRole}" LOGIN PASSWORD 'TempProbePass123!' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`,
      );

      const applied = await applyMigrations(adminDatabaseUrl, appRole);
      expect(applied).toContain('0010_phase1_lock_batch_privileges.sql');

      const privs = await adminPool.query<{
        public_exec: boolean;
        probe_exec: boolean;
        app_exec: boolean;
        owner_exec: boolean;
      }>(
        `SELECT
           has_function_privilege('public', 'public.lock_group_lesson_batch(uuid, timestamptz, timestamptz)', 'EXECUTE') AS public_exec,
           has_function_privilege($2, 'public.lock_group_lesson_batch(uuid, timestamptz, timestamptz)', 'EXECUTE') AS probe_exec,
           has_function_privilege($1, 'public.lock_group_lesson_batch(uuid, timestamptz, timestamptz)', 'EXECUTE') AS app_exec,
           has_function_privilege(current_user, 'public.lock_group_lesson_batch(uuid, timestamptz, timestamptz)', 'EXECUTE') AS owner_exec`,
        [appRole, probeRole],
      );
      expect(privs.rows[0]).toEqual({
        public_exec: false,
        probe_exec: false,
        app_exec: true,
        owner_exec: true,
      });
    });
  });

  it('Migration 0011 upgrade: aligns enforce_lesson_rules deadline to scheduled_end_at + 24 hours cleanly from 0010', async () => {
    await withTempPgAtMigration('0010_phase1_lock_batch_privileges.sql', async ({ adminPool, adminDatabaseUrl }) => {
      const applied = await applyMigrations(adminDatabaseUrl);
      expect(applied).toContain('0011_phase1_lesson_deadline_alignment.sql');

      const fnRes = await adminPool.query<{ prosrc: string }>(
        `SELECT prosrc FROM pg_proc WHERE proname = 'enforce_lesson_rules'`,
      );
      expect(fnRes.rows.length).toBe(1);
      expect(fnRes.rows[0]!.prosrc).toContain("OLD.scheduled_end_at + INTERVAL '24 hours'");
      expect(fnRes.rows[0]!.prosrc).not.toContain('OLD.lesson_date + 2');

      // Verify lessons_enforce_rules trigger remains enabled for BEFORE INSERT OR UPDATE
      const trigRes = await adminPool.query<{ tgenabled: string; tgdef: string }>(
        `SELECT tgenabled, pg_get_triggerdef(oid) AS tgdef
           FROM pg_trigger
          WHERE tgrelid = 'lessons'::regclass
            AND tgname = 'lessons_enforce_rules'
            AND NOT tgisinternal`,
      );
      expect(trigRes.rows.length).toBe(1);
      expect(trigRes.rows[0]!.tgenabled).toBe('O');
      expect(trigRes.rows[0]!.tgdef).toMatch(/BEFORE INSERT OR UPDATE ON public\.lessons/i);
    });
  });

  it('Migration 0012 upgrade: creates attendance enum, constraints, indexes, triggers, and least-privilege educore_app grants from 0011', async () => {
    await withTempPgAtMigration('0011_phase1_lesson_deadline_alignment.sql', async ({ adminPool, adminDatabaseUrl }) => {
      const appRole = 'educore_app';
      await adminPool.query(
        `CREATE ROLE "${appRole}" LOGIN PASSWORD 'TempUpgradePass123!' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`,
      );

      const applied = await applyMigrations(adminDatabaseUrl, appRole);
      expect(applied).toContain('0012_phase1_attendance.sql');

      // 1. Enum values
      const enumRes = await adminPool.query<{ enumlabel: string }>(
        `SELECT e.enumlabel
           FROM pg_enum e
           JOIN pg_type t ON t.oid = e.enumtypid
          WHERE t.typname = 'attendance_status'
          ORDER BY e.enumsortorder`,
      );
      expect(enumRes.rows.map((r) => r.enumlabel)).toEqual([
        'PRESENT',
        'ABSENT',
        'LATE',
        'EXCUSED',
      ]);

      // 2. Constraints on attendance and lessons
      const conRes = await adminPool.query<{ conname: string; convalidated: boolean }>(
        `SELECT conname, convalidated
           FROM pg_constraint
          WHERE conname IN (
            'lessons_group_id_unique',
            'attendance_lesson_student_unique',
            'attendance_group_branch_fk',
            'attendance_lesson_group_fk'
          )
          ORDER BY conname`,
      );
      expect(conRes.rows).toEqual([
        { conname: 'attendance_group_branch_fk', convalidated: true },
        { conname: 'attendance_lesson_group_fk', convalidated: true },
        { conname: 'attendance_lesson_student_unique', convalidated: true },
        { conname: 'lessons_group_id_unique', convalidated: true },
      ]);

      // 3. Indexes
      const idxRes = await adminPool.query<{ indexname: string }>(
        `SELECT indexname
           FROM pg_indexes
          WHERE schemaname = 'public'
            AND tablename = 'attendance'
            AND indexname IN (
              'idx_attendance_lesson_id',
              'idx_attendance_student_group',
              'idx_attendance_branch_id'
            )
          ORDER BY indexname`,
      );
      expect(idxRes.rows.map((r) => r.indexname)).toEqual([
        'idx_attendance_branch_id',
        'idx_attendance_lesson_id',
        'idx_attendance_student_group',
      ]);

      // 4. Triggers enabled
      const trigRes = await adminPool.query<{ tgname: string; tgenabled: string }>(
        `SELECT tgname, tgenabled
           FROM pg_trigger
          WHERE tgrelid = 'attendance'::regclass
            AND NOT tgisinternal
          ORDER BY tgname`,
      );
      expect(trigRes.rows).toEqual([
        { tgname: 'attendance_enforce_rules', tgenabled: 'O' },
        { tgname: 'attendance_no_delete', tgenabled: 'O' },
      ]);

      // 5. Least-privilege grants for educore_app: SELECT, INSERT, UPDATE only (NO DELETE, TRUNCATE, or PUBLIC SELECT)
      const privRes = await adminPool.query<{
        public_select: boolean;
        can_select: boolean;
        can_insert: boolean;
        can_update: boolean;
        can_delete: boolean;
        can_truncate: boolean;
      }>(
        `SELECT
           has_table_privilege('public', 'public.attendance', 'SELECT') AS public_select,
           has_table_privilege($1, 'public.attendance', 'SELECT') AS can_select,
           has_table_privilege($1, 'public.attendance', 'INSERT') AS can_insert,
           has_table_privilege($1, 'public.attendance', 'UPDATE') AS can_update,
           has_table_privilege($1, 'public.attendance', 'DELETE') AS can_delete,
           has_table_privilege($1, 'public.attendance', 'TRUNCATE') AS can_truncate`,
        [appRole],
      );
      expect(privRes.rows[0]).toEqual({
        public_select: false,
        can_select: true,
        can_insert: true,
        can_update: true,
        can_delete: false,
        can_truncate: false,
      });
    });
  });

  it('Migration 0013 upgrade: creates coin_ledger_entries enum, constraints, indexes, triggers, and append-only educore_app grants from 0012', async () => {
    await withTempPgAtMigration('0012_phase1_attendance.sql', async ({ adminPool, adminDatabaseUrl }) => {
      const appRole = 'educore_app';
      await adminPool.query(
        `CREATE ROLE "${appRole}" LOGIN PASSWORD 'TempUpgradePass123!' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`,
      );

      const applied = await applyMigrations(adminDatabaseUrl, appRole);
      expect(applied).toContain('0013_coin_ledger.sql');

      // 1. Enum values (only EARN and EARN_CORRECTION; no SPEND/REFUND)
      const enumRes = await adminPool.query<{ enumlabel: string }>(
        `SELECT e.enumlabel
           FROM pg_enum e
           JOIN pg_type t ON t.oid = e.enumtypid
          WHERE t.typname = 'coin_ledger_entry_type'
          ORDER BY e.enumsortorder`,
      );
      expect(enumRes.rows.map((r) => r.enumlabel)).toEqual(['EARN', 'EARN_CORRECTION']);

      // 2. Constraints on coin_ledger_entries and attendance
      const conRes = await adminPool.query<{ conname: string; convalidated: boolean }>(
        `SELECT conname, convalidated
           FROM pg_constraint
          WHERE conname IN (
            'attendance_provenance_unique',
            'coin_ledger_entry_amount_parent_check',
            'coin_ledger_teacher_idempotency_unique',
            'coin_ledger_provenance_unique',
            'coin_ledger_parent_fk',
            'coin_ledger_group_branch_fk',
            'coin_ledger_lesson_group_fk',
            'coin_ledger_attendance_fk'
          )
          ORDER BY conname`,
      );
      expect(conRes.rows).toHaveLength(8);
      for (const row of conRes.rows) {
        expect(row.convalidated).toBe(true);
      }

      // 3. Triggers on coin_ledger_entries
      const trigRes = await adminPool.query<{ tgname: string; tgenabled: string }>(
        `SELECT tgname, tgenabled
           FROM pg_trigger
          WHERE tgrelid = 'public.coin_ledger_entries'::regclass
            AND NOT tgisinternal
          ORDER BY tgname`,
      );
      expect(trigRes.rows.map((r) => r.tgname)).toEqual([
        'coin_ledger_enforce_rules',
        'coin_ledger_no_truncate',
        'coin_ledger_no_update_delete',
      ]);
      for (const row of trigRes.rows) {
        expect(row.tgenabled).toBe('O');
      }

      // 4. Append-only grants for educore_app: SELECT, INSERT only (NO UPDATE, DELETE, TRUNCATE, or PUBLIC SELECT)
      const privRes = await adminPool.query<{
        public_select: boolean;
        can_select: boolean;
        can_insert: boolean;
        can_update: boolean;
        can_delete: boolean;
        can_truncate: boolean;
      }>(
        `SELECT
           has_table_privilege('public', 'public.coin_ledger_entries', 'SELECT') AS public_select,
           has_table_privilege($1, 'public.coin_ledger_entries', 'SELECT') AS can_select,
           has_table_privilege($1, 'public.coin_ledger_entries', 'INSERT') AS can_insert,
           has_table_privilege($1, 'public.coin_ledger_entries', 'UPDATE') AS can_update,
           has_table_privilege($1, 'public.coin_ledger_entries', 'DELETE') AS can_delete,
           has_table_privilege($1, 'public.coin_ledger_entries', 'TRUNCATE') AS can_truncate`,
        [appRole],
      );
      expect(privRes.rows[0]).toEqual({
        public_select: false,
        can_select: true,
        can_insert: true,
        can_update: false,
        can_delete: false,
        can_truncate: false,
      });
    });
  });

  it('Migration 0014 upgrade: adds composite student/group history read indexes idempotently from 0013', async () => {
    await withTempPgAtMigration('0013_coin_ledger.sql', async ({ adminPool, adminDatabaseUrl }) => {
      const appRole = 'educore_app';
      await adminPool.query(
        `CREATE ROLE "${appRole}" LOGIN PASSWORD 'TempUpgradePass123!' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`,
      );

      const applied = await applyMigrations(adminDatabaseUrl, appRole);
      expect(applied).toEqual(['0014_coin_ledger_read_indexes.sql']);

      // Re-running applyMigrations is idempotent (already tracked in schema_migrations)
      const secondRun = await applyMigrations(adminDatabaseUrl, appRole);
      expect(secondRun).toEqual([]);

      const tracked = await adminPool.query<{ filename: string }>(
        `SELECT filename FROM schema_migrations WHERE filename = '0014_coin_ledger_read_indexes.sql'`,
      );
      expect(tracked.rowCount).toBe(1);

      // Verify both indexes exist, are valid, and have exact column order and DESC ordering
      const idxRes = await adminPool.query<{
        indexname: string;
        indisvalid: boolean;
        indexdef: string;
      }>(
        `SELECT
           c.relname AS indexname,
           i.indisvalid,
           pg_get_indexdef(i.indexrelid) AS indexdef
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         WHERE c.relname IN (
           'idx_coin_ledger_student_history',
           'idx_coin_ledger_group_history'
         )
         ORDER BY c.relname`,
      );

      expect(idxRes.rows).toHaveLength(2);
      const byName = new Map(idxRes.rows.map((r) => [r.indexname, r]));

      const groupIdx = byName.get('idx_coin_ledger_group_history');
      expect(groupIdx?.indisvalid).toBe(true);
      expect(groupIdx?.indexdef).toContain('(group_id, created_at DESC, id DESC)');

      const studentIdx = byName.get('idx_coin_ledger_student_history');
      expect(studentIdx?.indisvalid).toBe(true);
      expect(studentIdx?.indexdef).toContain('(student_id, created_at DESC, id DESC)');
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
