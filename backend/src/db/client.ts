import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema.js';

export type DbClient = NodePgDatabase<typeof schema>;

export interface DbConnection {
  pool: pg.Pool;
  db: DbClient;
  close: () => Promise<void>;
}

export function createDbConnection(connectionString: string): DbConnection {
  const pool = new pg.Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    options: '-c timezone=Asia/Tashkent',
  });

  const db = drizzle(pool, { schema });

  return {
    pool,
    db,
    close: async () => {
      await pool.end();
    },
  };
}
