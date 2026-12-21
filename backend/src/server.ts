import { buildApp } from './app.js';
import { loadEnv } from './config/env.js';
import { createDbConnection } from './db/client.js';

async function start(): Promise<void> {
  const env = loadEnv();
  const dbConn = createDbConnection(env.DATABASE_URL);
  const app = await buildApp({ db: dbConn.db, env });

  const shutdown = async () => {
    await app.close();
    await dbConn.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  await app.listen({ host: env.HOST, port: env.PORT });
}

start().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
