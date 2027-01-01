import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MIGRATIONS_DIR = path.resolve(__dirname, '../../drizzle');

export async function applyMigrations(
  adminConnectionString: string,
  appDbUser = process.env.APP_DB_USER ?? 'educore_app',
): Promise<string[]> {
  const client = new pg.Client({ connectionString: adminConnectionString });
  await client.connect();

  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const entries = await fs.readdir(MIGRATIONS_DIR);
    const sqlFiles = entries.filter((f) => f.endsWith('.sql')).sort();
    const applied: string[] = [];

    for (const file of sqlFiles) {
      const existing = await client.query<{ filename: string }>(
        'SELECT filename FROM schema_migrations WHERE filename = $1',
        [file],
      );
      if (existing.rowCount && existing.rowCount > 0) {
        continue;
      }

      const sql = await fs.readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }

    // Enforce least-privilege grants for the runtime application role if it exists.
    const roleCheck = await client.query<{ rolname: string }>(
      'SELECT rolname FROM pg_roles WHERE rolname = $1',
      [appDbUser],
    );
    if (roleCheck.rowCount && roleCheck.rowCount > 0) {
      const escapedRole = `"${appDbUser.replace(/"/g, '""')}"`;
      await client.query(`
        GRANT USAGE ON SCHEMA public TO ${escapedRole};
        REVOKE ALL ON TABLE audit_logs FROM ${escapedRole};
        GRANT SELECT, INSERT ON TABLE audit_logs TO ${escapedRole};
        GRANT USAGE, SELECT ON SEQUENCE audit_logs_id_seq TO ${escapedRole};
        REVOKE ALL ON TABLE branches, users, sessions FROM ${escapedRole};
        GRANT SELECT, INSERT, UPDATE ON TABLE branches, users TO ${escapedRole};
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE sessions TO ${escapedRole};
      `);

      // Grant Slice 2+ operational tables if present (no DELETE or TRUNCATE)
      const slice2Tables = [
        'subjects',
        'groups',
        'students',
        'group_teacher_assignments',
        'group_memberships',
        'lessons',
        'attendance',
      ];
      for (const tbl of slice2Tables) {
        const exists = await client.query<{ exists: boolean }>(
          `SELECT EXISTS (
            SELECT 1 FROM information_schema.tables
            WHERE table_schema = 'public' AND table_name = $1
          ) AS exists`,
          [tbl],
        );
        if (exists.rows[0]?.exists) {
          await client.query(`
            REVOKE ALL ON TABLE "${tbl}" FROM ${escapedRole};
            GRANT SELECT, INSERT, UPDATE ON TABLE "${tbl}" TO ${escapedRole};
          `);
        }
      }

      // Enforce runtime append-only privileges for educore_app (SELECT, INSERT only — UPDATE, DELETE, TRUNCATE revoked;
      // paired with mutation triggers, while PostgreSQL superusers/owners can bypass triggers and are outside this boundary)
      const appendOnlyTables = ['coin_ledger_entries'];
      for (const tbl of appendOnlyTables) {
        const exists = await client.query<{ exists: boolean }>(
          `SELECT EXISTS (
            SELECT 1 FROM information_schema.tables
            WHERE table_schema = 'public' AND table_name = $1
          ) AS exists`,
          [tbl],
        );
        if (exists.rows[0]?.exists) {
          await client.query(`
            REVOKE ALL ON TABLE "${tbl}" FROM ${escapedRole};
            GRANT SELECT, INSERT ON TABLE "${tbl}" TO ${escapedRole};
          `);
        }
      }

      // Grant EXECUTE on lock_group_lesson_batch helper if present (Migration 0009+)
      const fnExists = await client.query<{ exists: boolean }>(
        `SELECT EXISTS (
          SELECT 1
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public'
            AND p.proname = 'lock_group_lesson_batch'
        ) AS exists`,
      );
      if (fnExists.rows[0]?.exists) {
        await client.query(`
          REVOKE EXECUTE ON FUNCTION public.lock_group_lesson_batch(UUID, TIMESTAMPTZ, TIMESTAMPTZ)
          FROM PUBLIC;
          GRANT EXECUTE ON FUNCTION public.lock_group_lesson_batch(UUID, TIMESTAMPTZ, TIMESTAMPTZ)
          TO ${escapedRole};
        `);
      }
    }

    return applied;
  } finally {
    await client.end();
  }
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectExecution) {
  const conn = process.env.ADMIN_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!conn) {
    console.error('ADMIN_DATABASE_URL or DATABASE_URL is required');
    process.exit(1);
  }
  applyMigrations(conn)
    .then((applied) => {
      console.log(
        applied.length > 0
          ? `Applied migrations: ${applied.join(', ')}`
          : 'No pending migrations.',
      );
    })
    .catch((err) => {
      console.error('Migration failed:', err);
      process.exit(1);
    });
}
