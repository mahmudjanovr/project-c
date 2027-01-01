import { and, desc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { DbClient } from '../../db/client.js';
import {
  coinLedgerEntries,
  groupMemberships,
  groups,
  groupTeacherAssignments,
  students,
  users,
  type CoinLedgerEntryType,
  type UserRole,
} from '../../db/schema.js';
import { CoinLedgerDomainError } from './coin-ledger.service.js';

export const DEFAULT_READ_PAGE_LIMIT = 50;
export const MAX_READ_PAGE_LIMIT = 100;

export interface CoinLedgerReadActorContext {
  userId: string;
}

export interface CoinLedgerCursor {
  createdAt: string;
  id: string;
}

export interface CoinLedgerPublicEntry {
  id: string;
  entryType: CoinLedgerEntryType;
  branchId: string;
  groupId: string;
  lessonId: string;
  studentId: string;
  attendanceId: string;
  teacherId: string;
  amountDelta: number;
  parentEntryId: string | null;
  reason: string | null;
  createdAt: Date;
}

export interface StudentCoinBalanceInput {
  studentId: string;
  groupId?: string;
}

export interface StudentCoinBalanceResult {
  studentId: string;
  balance: number;
}

export interface StudentCoinHistoryInput {
  studentId: string;
  groupId?: string;
  limit?: number;
  cursor?: {
    createdAt: string | Date;
    id: string;
  } | null;
}

export interface GroupCoinHistoryInput {
  groupId: string;
  limit?: number;
  cursor?: {
    createdAt: string | Date;
    id: string;
  } | null;
}

export interface CoinLedgerHistoryResult {
  entries: CoinLedgerPublicEntry[];
  nextCursor: CoinLedgerCursor | null;
  hasMore: boolean;
}

const uuidSchema = z
  .string()
  .trim()
  .uuid()
  .transform((value) => value.toLowerCase());

const isoTimestampWithOffsetSchema = z
  .string()
  .trim()
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/,
    'Cursor createdAt must be an ISO-8601 timestamp with timezone offset.',
  )
  .refine((val) => !Number.isNaN(Date.parse(val)), 'Invalid cursor timestamp.');

const pageLimitSchema = z
  .number()
  .int()
  .min(1)
  .max(MAX_READ_PAGE_LIMIT)
  .default(DEFAULT_READ_PAGE_LIMIT);

function assertNoClientScopeOverride(input: object): void {
  const record = input as Record<string, unknown>;
  for (const forbidden of ['actorId', 'actorRole', 'role', 'teacherId', 'teacher_id', 'branchId', 'branch_id']) {
    if (forbidden in record) {
      throw new CoinLedgerDomainError(
        400,
        'VALIDATION_ERROR',
        'Ruxsat va filial doirasi mijoz tomonidan yuborilishi mumkin emas.',
      );
    }
  }
}

function parseUuidOrThrow(value: unknown, fieldLabel: string): string {
  const parsed = uuidSchema.safeParse(value);
  if (!parsed.success) {
    throw new CoinLedgerDomainError(400, 'VALIDATION_ERROR', `${fieldLabel} identifikatori noto‘g‘ri.`);
  }
  return parsed.data;
}

function parseLimitOrThrow(limit: unknown): number {
  const parsed = pageLimitSchema.safeParse(limit === undefined ? DEFAULT_READ_PAGE_LIMIT : limit);
  if (!parsed.success) {
    throw new CoinLedgerDomainError(
      400,
      'VALIDATION_ERROR',
      `Sahifa hajmi 1 dan ${MAX_READ_PAGE_LIMIT} gacha butun son bo‘lishi kerak.`,
    );
  }
  return parsed.data;
}

function parseCursorOrThrow(
  cursor: { createdAt: string | Date; id: string } | null | undefined,
): CoinLedgerCursor | null {
  if (cursor === undefined || cursor === null) {
    return null;
  }
  if (typeof cursor !== 'object') {
    throw new CoinLedgerDomainError(400, 'INVALID_CURSOR', 'Sahifalash kursori noto‘g‘ri.');
  }

  const parsedId = uuidSchema.safeParse(cursor.id);
  if (!parsedId.success) {
    throw new CoinLedgerDomainError(400, 'INVALID_CURSOR', 'Sahifalash kursori identifikatori noto‘g‘ri.');
  }

  let normalizedCreatedAt: string;
  if (cursor.createdAt instanceof Date) {
    if (Number.isNaN(cursor.createdAt.getTime())) {
      throw new CoinLedgerDomainError(400, 'INVALID_CURSOR', 'Sahifalash kursori vaqti noto‘g‘ri.');
    }
    normalizedCreatedAt = cursor.createdAt.toISOString();
  } else {
    const parsedTs = isoTimestampWithOffsetSchema.safeParse(cursor.createdAt);
    if (!parsedTs.success) {
      throw new CoinLedgerDomainError(400, 'INVALID_CURSOR', 'Sahifalash kursori vaqti noto‘g‘ri.');
    }
    normalizedCreatedAt = parsedTs.data;
  }

  return {
    createdAt: normalizedCreatedAt,
    id: parsedId.data,
  };
}

interface ResolvedReadScope {
  actorId: string;
  role: UserRole;
  branchId: string | null;
  activeGroupIds: string[] | null;
}

/**
 * Resolves the authenticated actor and their authorized READ scope inside the active
 * REPEATABLE READ READ ONLY transaction snapshot.
 *
 * Consistency boundary: authorization reflects the transaction snapshot established at
 * the first query of this transaction; concurrent revocation occurring after snapshot
 * acquisition takes effect on subsequent transactions.
 */
async function resolveReadScopeInTx(tx: DbClient, actorUserId: string): Promise<ResolvedReadScope> {
  const actorRows = await tx
    .select({
      id: users.id,
      role: users.role,
      branchId: users.branchId,
      isActive: users.isActive,
    })
    .from(users)
    .where(eq(users.id, actorUserId))
    .limit(1);

  const freshActor = actorRows[0];
  if (!freshActor || !freshActor.isActive) {
    throw new CoinLedgerDomainError(
      401,
      'UNAUTHENTICATED',
      'Sessiya yaroqsiz yoki foydalanuvchi nofaol.',
    );
  }

  if (freshActor.role === 'SYSTEM_ADMIN' || freshActor.role === 'TOP_MANAGER') {
    return {
      actorId: freshActor.id,
      role: freshActor.role,
      branchId: null,
      activeGroupIds: null,
    };
  }

  if (!freshActor.branchId) {
    throw new CoinLedgerDomainError(
      401,
      'UNAUTHENTICATED',
      'Sessiya yaroqsiz yoki filial biriktirilmagan.',
    );
  }

  if (freshActor.role === 'BRANCH_ADMIN') {
    return {
      actorId: freshActor.id,
      role: 'BRANCH_ADMIN',
      branchId: freshActor.branchId,
      activeGroupIds: null,
    };
  }

  // TEACHER: actively assigned groups within own branch only (revalidated in the same tx snapshot)
  const assignedRows = await tx
    .select({ groupId: groupTeacherAssignments.groupId })
    .from(groupTeacherAssignments)
    .innerJoin(groups, eq(groupTeacherAssignments.groupId, groups.id))
    .where(
      and(
        eq(groupTeacherAssignments.teacherId, freshActor.id),
        eq(groups.branchId, freshActor.branchId),
        sql`${groupTeacherAssignments.effectiveFrom} <= clock_timestamp()`,
        or(
          isNull(groupTeacherAssignments.effectiveTo),
          sql`${groupTeacherAssignments.effectiveTo} > clock_timestamp()`,
        ),
      ),
    );

  return {
    actorId: freshActor.id,
    role: 'TEACHER',
    branchId: freshActor.branchId,
    activeGroupIds: [...new Set(assignedRows.map((r) => r.groupId))],
  };
}

function buildStudentLedgerScopeConditions(
  scope: ResolvedReadScope,
  studentId: string,
  optionalGroupId?: string,
): SQL[] {
  const conditions: SQL[] = [eq(coinLedgerEntries.studentId, studentId)];

  if (scope.role === 'BRANCH_ADMIN') {
    conditions.push(eq(coinLedgerEntries.branchId, scope.branchId!));
  } else if (scope.role === 'TEACHER') {
    conditions.push(eq(coinLedgerEntries.branchId, scope.branchId!));
    conditions.push(inArray(coinLedgerEntries.groupId, scope.activeGroupIds!));
  }

  if (optionalGroupId) {
    conditions.push(eq(coinLedgerEntries.groupId, optionalGroupId));
  }

  return conditions;
}

async function assertStudentReadableInScope(
  tx: DbClient,
  scope: ResolvedReadScope,
  studentId: string,
  optionalGroupId?: string,
): Promise<void> {
  // Validate optional group filter within caller's scope (uniform NOT_FOUND on denial)
  if (optionalGroupId) {
    const groupRows = await tx
      .select({ id: groups.id, branchId: groups.branchId })
      .from(groups)
      .where(eq(groups.id, optionalGroupId))
      .limit(1);
    const group = groupRows[0];
    if (!group) {
      throw new CoinLedgerDomainError(404, 'NOT_FOUND', 'Resurs topilmadi.');
    }
    if (scope.role === 'BRANCH_ADMIN' && group.branchId !== scope.branchId) {
      throw new CoinLedgerDomainError(404, 'NOT_FOUND', 'Resurs topilmadi.');
    }
    if (
      scope.role === 'TEACHER' &&
      (group.branchId !== scope.branchId || !scope.activeGroupIds?.includes(group.id))
    ) {
      throw new CoinLedgerDomainError(404, 'NOT_FOUND', 'Resurs topilmadi.');
    }
  }

  const studentRows = await tx
    .select({ id: students.id, branchId: students.branchId })
    .from(students)
    .where(eq(students.id, studentId))
    .limit(1);

  const student = studentRows[0];
  if (!student) {
    throw new CoinLedgerDomainError(404, 'NOT_FOUND', 'Resurs topilmadi.');
  }

  if (scope.role === 'SYSTEM_ADMIN' || scope.role === 'TOP_MANAGER') {
    return;
  }

  if (scope.role === 'BRANCH_ADMIN') {
    if (student.branchId === scope.branchId) {
      return;
    }
    // Historical provenance access: student may have transferred branches, but own-branch ledger rows remain readable
    const ledgerRow = await tx
      .select({ id: coinLedgerEntries.id })
      .from(coinLedgerEntries)
      .where(
        and(
          eq(coinLedgerEntries.studentId, studentId),
          eq(coinLedgerEntries.branchId, scope.branchId!),
        ),
      )
      .limit(1);
    if (ledgerRow.length === 0) {
      throw new CoinLedgerDomainError(404, 'NOT_FOUND', 'Resurs topilmadi.');
    }
    return;
  }

  // TEACHER: must have at least one active assigned group AND student must have ledger provenance
  // or membership in one of those active assigned groups.
  const activeGroupIds = scope.activeGroupIds ?? [];
  if (activeGroupIds.length === 0) {
    throw new CoinLedgerDomainError(404, 'NOT_FOUND', 'Resurs topilmadi.');
  }

  const targetGroupIds = optionalGroupId ? [optionalGroupId] : activeGroupIds;

  const [ledgerMatch, membershipMatch] = await Promise.all([
    tx
      .select({ id: coinLedgerEntries.id })
      .from(coinLedgerEntries)
      .where(
        and(
          eq(coinLedgerEntries.studentId, studentId),
          eq(coinLedgerEntries.branchId, scope.branchId!),
          inArray(coinLedgerEntries.groupId, targetGroupIds),
        ),
      )
      .limit(1),
    tx
      .select({ id: groupMemberships.id })
      .from(groupMemberships)
      .where(
        and(
          eq(groupMemberships.studentId, studentId),
          eq(groupMemberships.branchId, scope.branchId!),
          inArray(groupMemberships.groupId, targetGroupIds),
        ),
      )
      .limit(1),
  ]);

  if (ledgerMatch.length === 0 && membershipMatch.length === 0) {
    throw new CoinLedgerDomainError(404, 'NOT_FOUND', 'Resurs topilmadi.');
  }
}

async function queryPaginatedLedgerEntries(
  tx: DbClient,
  whereConditions: SQL[],
  limit: number,
  cursor: CoinLedgerCursor | null,
): Promise<CoinLedgerHistoryResult> {
  const allConditions = [...whereConditions];
  if (cursor) {
    allConditions.push(
      sql`(${coinLedgerEntries.createdAt}, ${coinLedgerEntries.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`,
    );
  }

  const rows = await tx
    .select({
      id: coinLedgerEntries.id,
      entryType: coinLedgerEntries.entryType,
      branchId: coinLedgerEntries.branchId,
      groupId: coinLedgerEntries.groupId,
      lessonId: coinLedgerEntries.lessonId,
      studentId: coinLedgerEntries.studentId,
      attendanceId: coinLedgerEntries.attendanceId,
      teacherId: coinLedgerEntries.teacherId,
      amountDelta: coinLedgerEntries.amountDelta,
      parentEntryId: coinLedgerEntries.parentEntryId,
      reason: coinLedgerEntries.reason,
      createdAt: coinLedgerEntries.createdAt,
      createdAtCursor: sql<string>`to_char(${coinLedgerEntries.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    })
    .from(coinLedgerEntries)
    .where(and(...allConditions))
    .orderBy(desc(coinLedgerEntries.createdAt), desc(coinLedgerEntries.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const lastRow = pageRows[pageRows.length - 1];

  return {
    entries: pageRows.map((row) => ({
      id: row.id,
      entryType: row.entryType,
      branchId: row.branchId,
      groupId: row.groupId,
      lessonId: row.lessonId,
      studentId: row.studentId,
      attendanceId: row.attendanceId,
      teacherId: row.teacherId,
      amountDelta: row.amountDelta,
      parentEntryId: row.parentEntryId,
      reason: row.reason,
      createdAt: row.createdAt,
    })),
    nextCursor: hasMore && lastRow ? { createdAt: lastRow.createdAtCursor, id: lastRow.id } : null,
    hasMore,
  };
}

export async function getStudentCoinBalance(
  db: DbClient,
  actor: CoinLedgerReadActorContext,
  input: StudentCoinBalanceInput,
): Promise<StudentCoinBalanceResult> {
  assertNoClientScopeOverride(input);
  const actorUserId = parseUuidOrThrow(actor.userId, 'Foydalanuvchi');
  const studentId = parseUuidOrThrow(input.studentId, 'O‘quvchi');
  const optionalGroupId =
    input.groupId !== undefined ? parseUuidOrThrow(input.groupId, 'Guruh') : undefined;

  return db.transaction(
    async (tx) => {
      const txDb = tx as unknown as DbClient;
      const scope = await resolveReadScopeInTx(txDb, actorUserId);
      await assertStudentReadableInScope(txDb, scope, studentId, optionalGroupId);

      const conditions = buildStudentLedgerScopeConditions(scope, studentId, optionalGroupId);
      const rows = await txDb
        .select({
          total: sql<string>`COALESCE(SUM(${coinLedgerEntries.amountDelta}), 0)::text`,
        })
        .from(coinLedgerEntries)
        .where(and(...conditions));

      return {
        studentId,
        balance: Number(rows[0]?.total ?? '0'),
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

export async function getStudentCoinHistory(
  db: DbClient,
  actor: CoinLedgerReadActorContext,
  input: StudentCoinHistoryInput,
): Promise<CoinLedgerHistoryResult> {
  assertNoClientScopeOverride(input);
  const actorUserId = parseUuidOrThrow(actor.userId, 'Foydalanuvchi');
  const studentId = parseUuidOrThrow(input.studentId, 'O‘quvchi');
  const optionalGroupId =
    input.groupId !== undefined ? parseUuidOrThrow(input.groupId, 'Guruh') : undefined;
  const limit = parseLimitOrThrow(input.limit);
  const cursor = parseCursorOrThrow(input.cursor);

  return db.transaction(
    async (tx) => {
      const txDb = tx as unknown as DbClient;
      const scope = await resolveReadScopeInTx(txDb, actorUserId);
      await assertStudentReadableInScope(txDb, scope, studentId, optionalGroupId);

      const conditions = buildStudentLedgerScopeConditions(scope, studentId, optionalGroupId);
      return queryPaginatedLedgerEntries(txDb, conditions, limit, cursor);
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

export async function getGroupCoinHistory(
  db: DbClient,
  actor: CoinLedgerReadActorContext,
  input: GroupCoinHistoryInput,
): Promise<CoinLedgerHistoryResult> {
  assertNoClientScopeOverride(input);
  const actorUserId = parseUuidOrThrow(actor.userId, 'Foydalanuvchi');
  const groupId = parseUuidOrThrow(input.groupId, 'Guruh');
  const limit = parseLimitOrThrow(input.limit);
  const cursor = parseCursorOrThrow(input.cursor);

  return db.transaction(
    async (tx) => {
      const txDb = tx as unknown as DbClient;
      const scope = await resolveReadScopeInTx(txDb, actorUserId);

      const groupRows = await txDb
        .select({ id: groups.id, branchId: groups.branchId })
        .from(groups)
        .where(eq(groups.id, groupId))
        .limit(1);

      const group = groupRows[0];
      if (!group) {
        throw new CoinLedgerDomainError(404, 'NOT_FOUND', 'Resurs topilmadi.');
      }

      if (scope.role === 'BRANCH_ADMIN' && group.branchId !== scope.branchId) {
        throw new CoinLedgerDomainError(404, 'NOT_FOUND', 'Resurs topilmadi.');
      }

      if (
        scope.role === 'TEACHER' &&
        (group.branchId !== scope.branchId || !scope.activeGroupIds?.includes(group.id))
      ) {
        throw new CoinLedgerDomainError(404, 'NOT_FOUND', 'Resurs topilmadi.');
      }

      const conditions: SQL[] = [
        eq(coinLedgerEntries.groupId, group.id),
        eq(coinLedgerEntries.branchId, group.branchId),
      ];

      return queryPaginatedLedgerEntries(txDb, conditions, limit, cursor);
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
