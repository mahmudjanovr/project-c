import 'dotenv/config';
import { eq } from 'drizzle-orm';
import { createDbConnection } from '../db/client.js';
import { branches, users, type UserRole } from '../db/schema.js';
import { writeAuditLog } from '../modules/audit/audit.service.js';
import { hashPassword } from '../security/password.js';

async function runSeed(): Promise<void> {
  const conn = process.env.ADMIN_DATABASE_URL ?? process.env.DATABASE_URL;
  const seedPassword = process.env.SEED_PASSWORD;

  if (!conn) {
    throw new Error('ADMIN_DATABASE_URL or DATABASE_URL is required.');
  }
  if (!seedPassword) {
    throw new Error('SEED_PASSWORD environment variable is required (no hardcoded passwords).');
  }

  const passwordHash = await hashPassword(seedPassword);
  const dbConn = createDbConnection(conn);

  try {
    await dbConn.db.transaction(async (tx) => {
      const branchNames = ['Chilonzor filiali', 'Yunusobod filiali'];
      const branchMap = new Map<string, string>();

      for (const name of branchNames) {
        const existing = await tx.select().from(branches).where(eq(branches.name, name)).limit(1);
        if (existing[0]) {
          branchMap.set(name, existing[0].id);
        } else {
          const [created] = await tx.insert(branches).values({ name }).returning();
          if (created) {
            branchMap.set(name, created.id);
            await writeAuditLog(tx, {
              action: 'SEED_BRANCH_CREATED',
              entityType: 'branch',
              entityId: created.id,
              actorBranchId: created.id,
              metadata: { name },
            });
          }
        }
      }

      const demoUsers: Array<{
        email: string;
        fullName: string;
        role: UserRole;
        branchName: string | null;
      }> = [
        {
          email: 'top.manager@educore.uz',
          fullName: 'Sardor Karimov',
          role: 'TOP_MANAGER',
          branchName: null,
        },
        {
          email: 'manager@educore.uz',
          fullName: 'Dilnoza Rahimova',
          role: 'MANAGER',
          branchName: null,
        },
        {
          email: 'chilonzor.admin@educore.uz',
          fullName: 'Azizbek Tursunov',
          role: 'BRANCH_ADMIN',
          branchName: 'Chilonzor filiali',
        },
        {
          email: 'yunusobod.admin@educore.uz',
          fullName: 'Madina Alimova',
          role: 'BRANCH_ADMIN',
          branchName: 'Yunusobod filiali',
        },
        {
          email: 'ustoz.chilonzor@educore.uz',
          fullName: 'Jasur Qodirov',
          role: 'TEACHER',
          branchName: 'Chilonzor filiali',
        },
      ];

      for (const item of demoUsers) {
        const existing = await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.email, item.email))
          .limit(1);

        if (existing.length > 0) {
          continue;
        }

        const branchId = item.branchName ? (branchMap.get(item.branchName) ?? null) : null;
        const [created] = await tx
          .insert(users)
          .values({
            email: item.email,
            fullName: item.fullName,
            passwordHash,
            role: item.role,
            branchId,
          })
          .returning({ id: users.id });

        if (created) {
          await writeAuditLog(tx, {
            action: 'SEED_USER_CREATED',
            entityType: 'user',
            entityId: created.id,
            actorBranchId: branchId,
            metadata: { email: item.email, role: item.role },
          });
        }
      }
    });

    console.log('Demo seed completed.');
  } finally {
    await dbConn.close();
  }
}

runSeed().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
