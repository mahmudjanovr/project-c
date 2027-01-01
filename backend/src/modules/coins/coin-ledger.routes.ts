import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { USER_ROLES, type CoinLedgerEntry } from '../../db/schema.js';
import { requireAuth, requireRoles } from '../auth/auth.middleware.js';
import {
  getGroupCoinHistory,
  getStudentCoinBalance,
  getStudentCoinHistory,
  MAX_READ_PAGE_LIMIT,
  type CoinLedgerCursor,
} from './coin-ledger.read.service.js';
import {
  CoinLedgerDomainError,
  correctCoins,
  earnCoins,
} from './coin-ledger.service.js';

const earnBodySchema = z
  .object({
    lessonId: z.string().trim().uuid(),
    studentId: z.string().trim().uuid(),
    amount: z.number().int().min(0),
    reason: z.string().nullable().optional(),
  })
  .strict();

const correctionBodySchema = z
  .object({
    lessonId: z.string().trim().uuid(),
    studentId: z.string().trim().uuid(),
    amountDelta: z
      .number()
      .int()
      .refine((value) => value !== 0, 'Tuzatish miqdori 0 dan farqli butun son bo‘lishi kerak.'),
    parentEntryId: z.string().trim().uuid().optional(),
    reason: z.string().nullable().optional(),
  })
  .strict();

const studentIdParamSchema = z
  .object({
    studentId: z.string().trim().uuid(),
  })
  .strict();

const groupIdParamSchema = z
  .object({
    groupId: z.string().trim().uuid(),
  })
  .strict();

const studentBalanceQuerySchema = z
  .object({
    groupId: z.string().trim().uuid().optional(),
  })
  .strict();

const studentHistoryQuerySchema = z
  .object({
    groupId: z.string().trim().uuid().optional(),
    limit: z.coerce.number().int().min(1).max(MAX_READ_PAGE_LIMIT).optional(),
    cursor: z.string().min(1).max(512).optional(),
  })
  .strict();

const groupLedgerQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(MAX_READ_PAGE_LIMIT).optional(),
    cursor: z.string().min(1).max(512).optional(),
  })
  .strict();

const decodedCursorSchema = z
  .object({
    createdAt: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/),
    id: z.string().trim().uuid(),
  })
  .strict();

function encodeCursor(cursor: CoinLedgerCursor): string {
  return Buffer.from(
    JSON.stringify({ createdAt: cursor.createdAt, id: cursor.id }),
    'utf8',
  ).toString('base64url');
}

function decodeCursor(raw: string): CoinLedgerCursor {
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) {
    throw new CoinLedgerDomainError(400, 'INVALID_CURSOR', 'Sahifalash kursori noto‘g‘ri.');
  }

  let parsedJson: unknown;
  try {
    const decoded = Buffer.from(raw, 'base64url').toString('utf8');
    parsedJson = JSON.parse(decoded);
  } catch {
    throw new CoinLedgerDomainError(400, 'INVALID_CURSOR', 'Sahifalash kursori noto‘g‘ri.');
  }

  const parsed = decodedCursorSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new CoinLedgerDomainError(400, 'INVALID_CURSOR', 'Sahifalash kursori noto‘g‘ri.');
  }

  return {
    createdAt: parsed.data.createdAt,
    id: parsed.data.id.toLowerCase(),
  };
}

function extractSingleIdempotencyHeader(request: FastifyRequest): string | null {
  const raw = request.headers['idempotency-key'];
  if (typeof raw !== 'string') {
    return null;
  }
  return raw;
}

function serializeLedgerEntry(entry: CoinLedgerEntry) {
  return {
    id: entry.id,
    entryType: entry.entryType,
    branchId: entry.branchId,
    groupId: entry.groupId,
    lessonId: entry.lessonId,
    studentId: entry.studentId,
    attendanceId: entry.attendanceId,
    teacherId: entry.teacherId,
    amountDelta: entry.amountDelta,
    parentEntryId: entry.parentEntryId,
    reason: entry.reason,
    createdAt: entry.createdAt,
  };
}

function handleCoinLedgerError(err: unknown, reply: FastifyReply) {
  if (err instanceof CoinLedgerDomainError) {
    return reply.code(err.statusCode).send({
      error: err.errorCode,
      message: err.message,
    });
  }
  throw err;
}

export async function registerCoinLedgerRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/api/coins/earn',
    { preHandler: [requireAuth, requireRoles('TEACHER')] },
    async (request, reply) => {
      const authUser = request.authUser;
      if (!authUser) {
        return reply.code(401).send({
          error: 'UNAUTHENTICATED',
          message: 'Tizimga kirish talab qilinadi.',
        });
      }

      const rawIdempotencyKey = extractSingleIdempotencyHeader(request);
      if (rawIdempotencyKey === null) {
        return reply.code(400).send({
          error: 'INVALID_IDEMPOTENCY_KEY',
          message: 'Yaroqli bitta Idempotency-Key sarlavhasi talab qilinadi.',
        });
      }

      const parsed = earnBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'VALIDATION_ERROR',
          message: 'Coin kiritish ma’lumotlari noto‘g‘ri.',
          details: parsed.error.flatten(),
        });
      }

      try {
        const result = await earnCoins(
          app.db,
          {
            userId: authUser.id,
            ipAddress: request.ip,
            requestId: request.id,
          },
          {
            lessonId: parsed.data.lessonId,
            studentId: parsed.data.studentId,
            amount: parsed.data.amount,
            reason: parsed.data.reason,
            idempotencyKey: rawIdempotencyKey,
          },
        );

        return reply.code(result.replayed ? 200 : 201).send({
          entry: serializeLedgerEntry(result.entry),
          effectiveLessonAmount: result.effectiveLessonAmount,
          replayed: result.replayed,
        });
      } catch (err) {
        return handleCoinLedgerError(err, reply);
      }
    },
  );

  app.post(
    '/api/coins/corrections',
    { preHandler: [requireAuth, requireRoles('TEACHER')] },
    async (request, reply) => {
      const authUser = request.authUser;
      if (!authUser) {
        return reply.code(401).send({
          error: 'UNAUTHENTICATED',
          message: 'Tizimga kirish talab qilinadi.',
        });
      }

      const rawIdempotencyKey = extractSingleIdempotencyHeader(request);
      if (rawIdempotencyKey === null) {
        return reply.code(400).send({
          error: 'INVALID_IDEMPOTENCY_KEY',
          message: 'Yaroqli bitta Idempotency-Key sarlavhasi talab qilinadi.',
        });
      }

      const parsed = correctionBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'VALIDATION_ERROR',
          message: 'Coin tuzatish ma’lumotlari noto‘g‘ri.',
          details: parsed.error.flatten(),
        });
      }

      try {
        const result = await correctCoins(
          app.db,
          {
            userId: authUser.id,
            ipAddress: request.ip,
            requestId: request.id,
          },
          {
            lessonId: parsed.data.lessonId,
            studentId: parsed.data.studentId,
            amountDelta: parsed.data.amountDelta,
            parentEntryId: parsed.data.parentEntryId,
            reason: parsed.data.reason,
            idempotencyKey: rawIdempotencyKey,
          },
        );

        return reply.code(result.replayed ? 200 : 201).send({
          entry: serializeLedgerEntry(result.entry),
          effectiveLessonAmount: result.effectiveLessonAmount,
          replayed: result.replayed,
        });
      } catch (err) {
        return handleCoinLedgerError(err, reply);
      }
    },
  );

  app.get(
    '/api/coins/students/:studentId/balance',
    { preHandler: [requireAuth, requireRoles(...USER_ROLES)] },
    async (request, reply) => {
      const authUser = request.authUser;
      if (!authUser) {
        return reply.code(401).send({
          error: 'UNAUTHENTICATED',
          message: 'Tizimga kirish talab qilinadi.',
        });
      }

      const params = studentIdParamSchema.safeParse(request.params);
      const query = studentBalanceQuerySchema.safeParse(request.query);
      if (!params.success || !query.success) {
        return reply.code(400).send({
          error: 'VALIDATION_ERROR',
          message: 'So‘rov parametrlari noto‘g‘ri.',
        });
      }

      try {
        const result = await getStudentCoinBalance(
          app.db,
          { userId: authUser.id },
          {
            studentId: params.data.studentId,
            groupId: query.data.groupId,
          },
        );

        return reply.code(200).send({
          studentId: result.studentId,
          balance: result.balance,
        });
      } catch (err) {
        return handleCoinLedgerError(err, reply);
      }
    },
  );

  app.get(
    '/api/coins/students/:studentId/history',
    { preHandler: [requireAuth, requireRoles(...USER_ROLES)] },
    async (request, reply) => {
      const authUser = request.authUser;
      if (!authUser) {
        return reply.code(401).send({
          error: 'UNAUTHENTICATED',
          message: 'Tizimga kirish talab qilinadi.',
        });
      }

      const params = studentIdParamSchema.safeParse(request.params);
      const query = studentHistoryQuerySchema.safeParse(request.query);
      if (!params.success || !query.success) {
        return reply.code(400).send({
          error: 'VALIDATION_ERROR',
          message: 'So‘rov parametrlari noto‘g‘ri.',
        });
      }

      try {
        const cursor = query.data.cursor !== undefined ? decodeCursor(query.data.cursor) : null;
        const result = await getStudentCoinHistory(
          app.db,
          { userId: authUser.id },
          {
            studentId: params.data.studentId,
            groupId: query.data.groupId,
            limit: query.data.limit,
            cursor,
          },
        );

        return reply.code(200).send({
          entries: result.entries,
          nextCursor: result.nextCursor ? encodeCursor(result.nextCursor) : null,
          hasMore: result.hasMore,
        });
      } catch (err) {
        return handleCoinLedgerError(err, reply);
      }
    },
  );

  app.get(
    '/api/coins/groups/:groupId/ledger',
    { preHandler: [requireAuth, requireRoles(...USER_ROLES)] },
    async (request, reply) => {
      const authUser = request.authUser;
      if (!authUser) {
        return reply.code(401).send({
          error: 'UNAUTHENTICATED',
          message: 'Tizimga kirish talab qilinadi.',
        });
      }

      const params = groupIdParamSchema.safeParse(request.params);
      const query = groupLedgerQuerySchema.safeParse(request.query);
      if (!params.success || !query.success) {
        return reply.code(400).send({
          error: 'VALIDATION_ERROR',
          message: 'So‘rov parametrlari noto‘g‘ri.',
        });
      }

      try {
        const cursor = query.data.cursor !== undefined ? decodeCursor(query.data.cursor) : null;
        const result = await getGroupCoinHistory(
          app.db,
          { userId: authUser.id },
          {
            groupId: params.data.groupId,
            limit: query.data.limit,
            cursor,
          },
        );

        return reply.code(200).send({
          entries: result.entries,
          nextCursor: result.nextCursor ? encodeCursor(result.nextCursor) : null,
          hasMore: result.hasMore,
        });
      } catch (err) {
        return handleCoinLedgerError(err, reply);
      }
    },
  );
}
