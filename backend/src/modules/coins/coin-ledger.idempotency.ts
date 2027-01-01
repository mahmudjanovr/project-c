import crypto from 'node:crypto';
import { z } from 'zod';

export const IDEMPOTENCY_KEY_MIN_LENGTH = 1;
export const IDEMPOTENCY_KEY_MAX_LENGTH = 128;
export const COIN_LEDGER_REASON_MAX_LENGTH = 500;

export type CoinLedgerIdempotencyErrorCode =
  | 'INVALID_IDEMPOTENCY_KEY'
  | 'INVALID_IDEMPOTENCY_PAYLOAD';

export class CoinLedgerIdempotencyError extends Error {
  constructor(
    public readonly code: CoinLedgerIdempotencyErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'CoinLedgerIdempotencyError';
  }
}

const uuidSchema = z
  .string()
  .trim()
  .uuid()
  .transform((value) => value.toLowerCase());

const normalizedReasonSchema = z
  .union([z.string(), z.null(), z.undefined()])
  .transform((value) => {
    if (value === null || value === undefined) {
      return null;
    }
    const trimmed = value.trim();
    return trimmed.length === 0 ? null : trimmed;
  })
  .refine(
    (value) => value === null || value.length <= COIN_LEDGER_REASON_MAX_LENGTH,
    `Reason must be at most ${COIN_LEDGER_REASON_MAX_LENGTH} characters`,
  );

const earnIdempotencyPayloadSchema = z
  .object({
    entryType: z.literal('EARN'),
    lessonId: uuidSchema,
    studentId: uuidSchema,
    amount: z.number().int().min(0),
    reason: normalizedReasonSchema.optional(),
  })
  .strict();

const earnCorrectionIdempotencyPayloadSchema = z
  .object({
    entryType: z.literal('EARN_CORRECTION'),
    lessonId: uuidSchema,
    studentId: uuidSchema,
    amountDelta: z
      .number()
      .int()
      .refine((value) => value !== 0, 'Correction amountDelta must be non-zero'),
    reason: normalizedReasonSchema.optional(),
  })
  .strict();

const coinLedgerIdempotencyPayloadSchema = z.discriminatedUnion('entryType', [
  earnIdempotencyPayloadSchema,
  earnCorrectionIdempotencyPayloadSchema,
]);

export interface EarnIdempotencyPayload {
  entryType: 'EARN';
  lessonId: string;
  studentId: string;
  amount: number;
  reason?: string | null;
}

export interface EarnCorrectionIdempotencyPayload {
  entryType: 'EARN_CORRECTION';
  lessonId: string;
  studentId: string;
  amountDelta: number;
  reason?: string | null;
}

export type CoinLedgerIdempotencyPayload =
  | EarnIdempotencyPayload
  | EarnCorrectionIdempotencyPayload;

export function validateIdempotencyKey(rawKey: unknown): string {
  if (typeof rawKey !== 'string') {
    throw new CoinLedgerIdempotencyError(
      'INVALID_IDEMPOTENCY_KEY',
      'Idempotency key must be a non-empty string.',
    );
  }

  const normalized = rawKey.trim();
  if (normalized.length < IDEMPOTENCY_KEY_MIN_LENGTH) {
    throw new CoinLedgerIdempotencyError(
      'INVALID_IDEMPOTENCY_KEY',
      'Idempotency key must not be empty.',
    );
  }

  if (normalized.length > IDEMPOTENCY_KEY_MAX_LENGTH) {
    throw new CoinLedgerIdempotencyError(
      'INVALID_IDEMPOTENCY_KEY',
      `Idempotency key must be at most ${IDEMPOTENCY_KEY_MAX_LENGTH} characters.`,
    );
  }

  return normalized;
}

export function serializeCanonicalCoinLedgerPayload(
  input: CoinLedgerIdempotencyPayload,
): string {
  const parsed = coinLedgerIdempotencyPayloadSchema.safeParse(input);
  if (!parsed.success) {
    throw new CoinLedgerIdempotencyError(
      'INVALID_IDEMPOTENCY_PAYLOAD',
      'Invalid Coin Ledger idempotency payload.',
    );
  }

  const data = parsed.data;
  const reason = data.reason ?? null;

  if (data.entryType === 'EARN') {
    return JSON.stringify({
      v: 1,
      entryType: 'EARN',
      lessonId: data.lessonId,
      studentId: data.studentId,
      amount: data.amount,
      reason,
    });
  }

  return JSON.stringify({
    v: 1,
    entryType: 'EARN_CORRECTION',
    lessonId: data.lessonId,
    studentId: data.studentId,
    amountDelta: data.amountDelta,
    reason,
  });
}

export function computeCoinLedgerPayloadHash(
  input: CoinLedgerIdempotencyPayload,
): string {
  const canonicalJson = serializeCanonicalCoinLedgerPayload(input);
  return crypto.createHash('sha256').update(canonicalJson, 'utf8').digest('hex');
}
