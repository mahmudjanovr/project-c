import type { DbClient } from '../../db/client.js';
import { auditLogs, type UserRole } from '../../db/schema.js';

export interface AuditEntryInput {
  actorUserId?: string | null;
  actorRole?: UserRole | null;
  actorBranchId?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  metadata?: Record<string, unknown>;
  ipAddress?: string | null;
  requestId?: string | null;
}

export async function writeAuditLog(db: DbClient, input: AuditEntryInput): Promise<void> {
  await db.insert(auditLogs).values({
    actorUserId: input.actorUserId ?? null,
    actorRole: input.actorRole ?? null,
    actorBranchId: input.actorBranchId ?? null,
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId ?? null,
    metadata: input.metadata ?? {},
    ipAddress: input.ipAddress ?? null,
    requestId: input.requestId ?? null,
  });
}
