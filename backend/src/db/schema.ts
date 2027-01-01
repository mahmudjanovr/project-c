import { sql } from 'drizzle-orm';
import {
  bigserial,
  boolean,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  time,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const USER_ROLES = [
  'SYSTEM_ADMIN',
  'TOP_MANAGER',
  'BRANCH_ADMIN',
  'TEACHER',
] as const;

export type UserRole = (typeof USER_ROLES)[number];

export const SCHEDULE_DAYS = ['ODD', 'EVEN'] as const;
export type ScheduleDays = (typeof SCHEDULE_DAYS)[number];

export const LESSON_STATUSES = ['SCHEDULED', 'COMPLETED', 'CANCELLED', 'RESCHEDULED'] as const;
export type LessonStatus = (typeof LESSON_STATUSES)[number];

export const ATTENDANCE_STATUSES = ['PRESENT', 'ABSENT', 'LATE', 'EXCUSED'] as const;
export type AttendanceStatus = (typeof ATTENDANCE_STATUSES)[number];

export const COIN_LEDGER_ENTRY_TYPES = ['EARN', 'EARN_CORRECTION'] as const;
export type CoinLedgerEntryType = (typeof COIN_LEDGER_ENTRY_TYPES)[number];

export const userRoleEnum = pgEnum('user_role', USER_ROLES);
export const scheduleDaysEnum = pgEnum('schedule_days', SCHEDULE_DAYS);
export const lessonStatusEnum = pgEnum('lesson_status', LESSON_STATUSES);
export const attendanceStatusEnum = pgEnum('attendance_status', ATTENDANCE_STATUSES);
export const coinLedgerEntryTypeEnum = pgEnum('coin_ledger_entry_type', COIN_LEDGER_ENTRY_TYPES);

export const branches = pgTable('branches', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: text('name').notNull().unique(),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const users = pgTable(
  'users',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    email: text('email').notNull().unique(),
    fullName: text('full_name').notNull(),
    passwordHash: text('password_hash').notNull(),
    role: userRoleEnum('role').notNull(),
    branchId: uuid('branch_id').references(() => branches.id, { onDelete: 'restrict' }),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_users_branch_id').on(table.branchId),
    index('idx_users_role').on(table.role),
  ],
);

export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tokenHash: text('token_hash').notNull().unique(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
  },
  (table) => [
    index('idx_sessions_user_id').on(table.userId),
    index('idx_sessions_expires_at').on(table.expiresAt),
  ],
);

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'restrict' }),
    actorRole: text('actor_role'),
    actorBranchId: uuid('actor_branch_id').references(() => branches.id, { onDelete: 'restrict' }),
    action: text('action').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    ipAddress: text('ip_address'),
    requestId: text('request_id'),
  },
  (table) => [
    index('idx_audit_logs_occurred_at').on(table.occurredAt),
    index('idx_audit_logs_actor_branch_id').on(table.actorBranchId, table.occurredAt),
    index('idx_audit_logs_entity').on(table.entityType, table.entityId),
  ],
);

export type Branch = typeof branches.$inferSelect;
export type User = typeof users.$inferSelect;
export type Session = typeof sessions.$inferSelect;
export type AuditLog = typeof auditLogs.$inferSelect;

export const subjects = pgTable(
  'subjects',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    branchId: uuid('branch_id')
      .notNull()
      .references(() => branches.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_subjects_branch_id').on(table.branchId)],
);

export const groups = pgTable(
  'groups',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    branchId: uuid('branch_id')
      .notNull()
      .references(() => branches.id, { onDelete: 'restrict' }),
    subjectId: uuid('subject_id')
      .notNull()
      .references(() => subjects.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    scheduleDays: scheduleDaysEnum('schedule_days').notNull(),
    startTime: time('start_time').notNull(),
    endTime: time('end_time').notNull(),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_groups_branch_id').on(table.branchId),
    index('idx_groups_subject_id').on(table.subjectId),
  ],
);

export const students = pgTable(
  'students',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    branchId: uuid('branch_id')
      .notNull()
      .references(() => branches.id, { onDelete: 'restrict' }),
    fullName: text('full_name').notNull(),
    phone: text('phone'),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_students_branch_id').on(table.branchId)],
);

export const groupTeacherAssignments = pgTable(
  'group_teacher_assignments',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    groupId: uuid('group_id')
      .notNull()
      .references(() => groups.id, { onDelete: 'restrict' }),
    teacherId: uuid('teacher_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    effectiveFrom: timestamp('effective_from', { withTimezone: true }).notNull(),
    effectiveTo: timestamp('effective_to', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_gta_group_id').on(table.groupId),
    index('idx_gta_teacher_id').on(table.teacherId),
  ],
);

export const groupMemberships = pgTable(
  'group_memberships',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    branchId: uuid('branch_id').notNull(),
    studentId: uuid('student_id').notNull(),
    groupId: uuid('group_id').notNull(),
    subjectId: uuid('subject_id').notNull(),
    effectiveFrom: timestamp('effective_from', { withTimezone: true }).notNull(),
    effectiveTo: timestamp('effective_to', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_gm_group_id').on(table.groupId),
    index('idx_gm_student_id').on(table.studentId),
    index('idx_gm_branch_id').on(table.branchId),
  ],
);

export const lessons = pgTable(
  'lessons',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    groupId: uuid('group_id')
      .notNull()
      .references(() => groups.id, { onDelete: 'restrict' }),
    lessonDate: date('lesson_date', { mode: 'string' }).notNull(),
    scheduledStartAt: timestamp('scheduled_start_at', { withTimezone: true }).notNull(),
    scheduledEndAt: timestamp('scheduled_end_at', { withTimezone: true }).notNull(),
    status: lessonStatusEnum('status').notNull().default('SCHEDULED'),
    rescheduledFromLessonId: uuid('rescheduled_from_lesson_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_lessons_group_date').on(table.groupId, table.lessonDate)],
);

export const attendance = pgTable(
  'attendance',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    lessonId: uuid('lesson_id').notNull(),
    groupId: uuid('group_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    studentId: uuid('student_id')
      .notNull()
      .references(() => students.id, { onDelete: 'restrict' }),
    status: attendanceStatusEnum('status').notNull(),
    markedByUserId: uuid('marked_by_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('attendance_lesson_student_unique').on(table.lessonId, table.studentId),
    unique('attendance_provenance_unique').on(
      table.id,
      table.branchId,
      table.groupId,
      table.lessonId,
      table.studentId,
    ),
    foreignKey({
      name: 'attendance_group_branch_fk',
      columns: [table.branchId, table.groupId],
      foreignColumns: [groups.branchId, groups.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'attendance_lesson_group_fk',
      columns: [table.groupId, table.lessonId],
      foreignColumns: [lessons.groupId, lessons.id],
    }).onDelete('restrict'),
    index('idx_attendance_lesson_id').on(table.lessonId),
    index('idx_attendance_student_group').on(table.studentId, table.groupId),
    index('idx_attendance_branch_id').on(table.branchId),
  ],
);

// Authoritative SQL migrations: 0013_coin_ledger.sql and 0014_coin_ledger_read_indexes.sql.
// SQL-only invariants not expressible or intentionally omitted here:
// - CHECK constraints (amount/parent, non-self parent, key/hash/reason lengths) remain authoritative in SQL migrations.
// - Append-only mutation triggers (UPDATE/DELETE/TRUNCATE) and business/deadline/assignment triggers are SQL-managed.
// - Runtime educore_app privileges (SELECT, INSERT only) are managed through migrate.ts.
// - Do not use `drizzle-kit push` or `drizzle-kit generate` as the migration mechanism.
export const coinLedgerEntries = pgTable(
  'coin_ledger_entries',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    entryType: coinLedgerEntryTypeEnum('entry_type').notNull(),
    branchId: uuid('branch_id').notNull(),
    groupId: uuid('group_id').notNull(),
    lessonId: uuid('lesson_id').notNull(),
    studentId: uuid('student_id')
      .notNull()
      .references(() => students.id, { onDelete: 'restrict' }),
    attendanceId: uuid('attendance_id').notNull(),
    teacherId: uuid('teacher_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    amountDelta: integer('amount_delta').notNull(),
    parentEntryId: uuid('parent_entry_id'),
    idempotencyKey: text('idempotency_key').notNull(),
    requestPayloadHash: text('request_payload_hash').notNull(),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('coin_ledger_teacher_idempotency_unique').on(table.teacherId, table.idempotencyKey),
    unique('coin_ledger_provenance_unique').on(
      table.id,
      table.branchId,
      table.groupId,
      table.lessonId,
      table.studentId,
      table.attendanceId,
    ),
    foreignKey({
      name: 'coin_ledger_parent_fk',
      columns: [
        table.parentEntryId,
        table.branchId,
        table.groupId,
        table.lessonId,
        table.studentId,
        table.attendanceId,
      ],
      foreignColumns: [
        table.id,
        table.branchId,
        table.groupId,
        table.lessonId,
        table.studentId,
        table.attendanceId,
      ],
    }).onDelete('restrict'),
    foreignKey({
      name: 'coin_ledger_group_branch_fk',
      columns: [table.branchId, table.groupId],
      foreignColumns: [groups.branchId, groups.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'coin_ledger_lesson_group_fk',
      columns: [table.groupId, table.lessonId],
      foreignColumns: [lessons.groupId, lessons.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'coin_ledger_attendance_fk',
      columns: [
        table.attendanceId,
        table.branchId,
        table.groupId,
        table.lessonId,
        table.studentId,
      ],
      foreignColumns: [
        attendance.id,
        attendance.branchId,
        attendance.groupId,
        attendance.lessonId,
        attendance.studentId,
      ],
    }).onDelete('restrict'),
    uniqueIndex('coin_ledger_one_earn_per_lesson_student')
      .on(table.lessonId, table.studentId)
      .where(sql`${table.entryType} = 'EARN'`),
    index('idx_coin_ledger_student_group').on(table.studentId, table.groupId),
    index('idx_coin_ledger_lesson_student').on(table.lessonId, table.studentId),
    index('idx_coin_ledger_branch_id').on(table.branchId),
    index('idx_coin_ledger_parent_entry_id')
      .on(table.parentEntryId)
      .where(sql`${table.parentEntryId} IS NOT NULL`),
    index('idx_coin_ledger_teacher_id').on(table.teacherId),
    index('idx_coin_ledger_student_history').on(
      table.studentId.asc(),
      table.createdAt.desc(),
      table.id.desc(),
    ),
    index('idx_coin_ledger_group_history').on(
      table.groupId.asc(),
      table.createdAt.desc(),
      table.id.desc(),
    ),
  ],
);

export type Subject = typeof subjects.$inferSelect;
export type Group = typeof groups.$inferSelect;
export type Student = typeof students.$inferSelect;
export type GroupTeacherAssignment = typeof groupTeacherAssignments.$inferSelect;
export type GroupMembership = typeof groupMemberships.$inferSelect;
export type Lesson = typeof lessons.$inferSelect;
export type Attendance = typeof attendance.$inferSelect;
export type CoinLedgerEntry = typeof coinLedgerEntries.$inferSelect;
