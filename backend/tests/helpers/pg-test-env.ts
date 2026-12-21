import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';
import { createDbConnection, type DbConnection } from '../../src/db/client.js';
import { applyMigrations } from '../../src/db/migrate.js';

export interface PgTestContext {
  adminPool: pg.Pool;
  appConn: DbConnection;
  appDatabaseUrl: string;
  adminDatabaseUrl: string;
  cleanup: () => Promise<void>;
}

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

export async function startPgTestContext(): Promise<PgTestContext> {
  const dbName = `educore_test_${crypto.randomBytes(4).toString('hex')}`;
  const appRole = 'educore_app';
  const appPass = crypto.randomBytes(16).toString('hex');

  let embedded: EmbeddedPostgres | null = null;
  let dataDir: string | null = null;
  let baseAdminUrl: string;
  let host: string;
  let port: number;
  let superUser: string;
  let superPass: string;

  if (process.env.TEST_ADMIN_DATABASE_URL) {
    baseAdminUrl = process.env.TEST_ADMIN_DATABASE_URL;
    const parsed = new URL(baseAdminUrl);
    host = parsed.hostname;
    port = Number(parsed.port || 5432);
    superUser = decodeURIComponent(parsed.username);
    superPass = decodeURIComponent(parsed.password);
  } else {
    port = await getFreePort();
    host = '127.0.0.1';
    superUser = 'educore_migrator';
    superPass = crypto.randomBytes(16).toString('hex');
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'educore-pg16-'));

    embedded = new EmbeddedPostgres({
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
    baseAdminUrl = `postgres://${encodeURIComponent(superUser)}:${encodeURIComponent(superPass)}@${host}:${port}/postgres`;
  }

  const setupClient = new pg.Client({ connectionString: baseAdminUrl });
  await setupClient.connect();
  try {
    await setupClient.query(`CREATE DATABASE "${dbName}"`);
    const roleExists = await setupClient.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [
      appRole,
    ]);
    if (!roleExists.rowCount) {
      await setupClient.query(
        `CREATE ROLE "${appRole}" LOGIN PASSWORD '${appPass}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`,
      );
    } else {
      await setupClient.query(`ALTER ROLE "${appRole}" WITH LOGIN PASSWORD '${appPass}'`);
    }
    await setupClient.query(`GRANT CONNECT ON DATABASE "${dbName}" TO "${appRole}"`);
  } finally {
    await setupClient.end();
  }

  const adminDatabaseUrl = `postgres://${encodeURIComponent(superUser)}:${encodeURIComponent(superPass)}@${host}:${port}/${dbName}`;
  const appDatabaseUrl = `postgres://${encodeURIComponent(appRole)}:${encodeURIComponent(appPass)}@${host}:${port}/${dbName}`;

  await applyMigrations(adminDatabaseUrl, appRole);

  const adminPool = new pg.Pool({ connectionString: adminDatabaseUrl });
  const appConn = createDbConnection(appDatabaseUrl);

  return {
    adminPool,
    appConn,
    appDatabaseUrl,
    adminDatabaseUrl,
    cleanup: async () => {
      await appConn.close();
      await adminPool.end();
      if (embedded) {
        await embedded.stop();
      }
      if (dataDir) {
        await fs.rm(dataDir, { recursive: true, force: true });
      }
    },
  };
}
