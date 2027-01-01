import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { CoinLedgerEntry } from '../../db/schema.js';
import { requireAuth, requireRoles } from '../auth/auth.middleware.js';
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
}
