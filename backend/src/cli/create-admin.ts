import 'dotenv/config';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { createDbConnection, type DbClient } from '../db/client.js';
import { users } from '../db/schema.js';
import { writeAuditLog } from '../modules/audit/audit.service.js';
import { hashPassword, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from '../security/password.js';

const createAdminSchema = z.object({
  email: z.string().trim().email().max(255),
  fullName: z.string().trim().min(2).max(150),
  password: z.string().min(MIN_PASSWORD_LENGTH).max(MAX_PASSWORD_LENGTH),
});

export interface CreateFirstAdminInput {
  email: string;
  fullName: string;
  password: string;
}

export async function createFirstSystemAdmin(
  db: DbClient,
  rawInput: CreateFirstAdminInput,
): Promise<{ id: string; email: string; fullName: string; role: 'SYSTEM_ADMIN' }> {
  const parsed = createAdminSchema.parse(rawInput);
  const normalizedEmail = parsed.email.toLowerCase();
  const passwordHash = await hashPassword(parsed.password);

  return db.transaction(async (tx) => {
    const existingAdmins = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.role, 'SYSTEM_ADMIN'))
      .limit(1);

    if (existingAdmins.length > 0) {
      throw new Error('SYSTEM_ADMIN already exists. This CLI command can only be used once.');
    }

    const [created] = await tx
      .insert(users)
      .values({
        email: normalizedEmail,
        fullName: parsed.fullName,
        passwordHash,
        role: 'SYSTEM_ADMIN',
        branchId: null,
      })
      .returning({
        id: users.id,
        email: users.email,
        fullName: users.fullName,
      });

    if (!created) {
      throw new Error('Failed to create SYSTEM_ADMIN.');
    }

    await writeAuditLog(tx, {
      actorUserId: created.id,
      actorRole: 'SYSTEM_ADMIN',
      actorBranchId: null,
      action: 'SYSTEM_ADMIN_BOOTSTRAPPED',
      entityType: 'user',
      entityId: created.id,
      metadata: { email: created.email, source: 'cli' },
    });

    return {
      ...created,
      role: 'SYSTEM_ADMIN',
    };
  });
}

function parseArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return undefined;
  return process.argv[idx + 1];
}

const __filename = fileURLToPath(import.meta.url);
const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectExecution) {
  const conn = process.env.ADMIN_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!conn) {
    console.error('ADMIN_DATABASE_URL or DATABASE_URL is required.');
    process.exit(1);
  }

  (async () => {
    let email = parseArg('--email');
    let fullName = parseArg('--name');
    let password = parseArg('--password');

    if (!email || !fullName || !password) {
      if (!process.stdin.isTTY) {
        console.error(
          'Non-interactive mode requires --email, --name, and --password (no default password is allowed).',
        );
        process.exit(1);
      }
      const rl = readline.createInterface({ input, output });
      try {
        email = email ?? (await rl.question('SYSTEM_ADMIN email: '));
        fullName = fullName ?? (await rl.question('Full name: '));
        password = password ?? (await rl.question(`Password (min ${MIN_PASSWORD_LENGTH} chars): `));
      } finally {
        rl.close();
      }
    }

    const dbConn = createDbConnection(conn);
    try {
      const admin = await createFirstSystemAdmin(dbConn.db, { email, fullName, password });
      console.log(`Created first SYSTEM_ADMIN: ${admin.email} (${admin.id})`);
    } finally {
      await dbConn.close();
    }
  })().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
