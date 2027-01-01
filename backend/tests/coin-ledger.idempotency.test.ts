import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CoinLedgerIdempotencyError,
  computeCoinLedgerPayloadHash,
  IDEMPOTENCY_KEY_MAX_LENGTH,
  serializeCanonicalCoinLedgerPayload,
  validateIdempotencyKey,
  type CoinLedgerIdempotencyPayload,
} from '../src/modules/coins/coin-ledger.idempotency.js';

const LESSON_ID_LOWER = '11111111-2222-4333-8444-555555555555';
const LESSON_ID_UPPER = '11111111-2222-4333-8444-555555555555'.toUpperCase();
const OTHER_LESSON_ID = '99999999-2222-4333-8444-555555555555';

const STUDENT_ID_LOWER = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const STUDENT_ID_UPPER = 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE';
const OTHER_STUDENT_ID = 'ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('Coin Ledger Idempotency Utility', () => {
  describe('validateIdempotencyKey', () => {
    it('accepts a valid key and trims leading/trailing whitespace', () => {
      expect(validateIdempotencyKey('earn-req-001')).toBe('earn-req-001');
      expect(validateIdempotencyKey('  \t earn-req-001 \n ')).toBe('earn-req-001');
      expect(validateIdempotencyKey('a'.repeat(IDEMPOTENCY_KEY_MAX_LENGTH))).toBe(
        'a'.repeat(IDEMPOTENCY_KEY_MAX_LENGTH),
      );
      expect(validateIdempotencyKey(`  ${'b'.repeat(IDEMPOTENCY_KEY_MAX_LENGTH)}  `)).toBe(
        'b'.repeat(IDEMPOTENCY_KEY_MAX_LENGTH),
      );
    });

    it('rejects empty, whitespace-only, over-128-char, and non-string keys', () => {
      const invalidValues: unknown[] = [
        '',
        '   ',
        '\t\n ',
        'x'.repeat(IDEMPOTENCY_KEY_MAX_LENGTH + 1),
        undefined,
        null,
        12345,
        true,
        ['key-1'],
        { key: 'key-1' },
      ];

      for (const bad of invalidValues) {
        expect(() => validateIdempotencyKey(bad)).toThrowError(CoinLedgerIdempotencyError);
        try {
          validateIdempotencyKey(bad);
        } catch (err) {
          expect(err).toBeInstanceOf(CoinLedgerIdempotencyError);
          expect((err as CoinLedgerIdempotencyError).code).toBe('INVALID_IDEMPOTENCY_KEY');
        }
      }
    });
  });

  describe('computeCoinLedgerPayloadHash', () => {
    it('produces a deterministic lowercase 64-char SHA-256 hex digest matching a fixed vector', () => {
      const payload: CoinLedgerIdempotencyPayload = {
        entryType: 'EARN',
        lessonId: LESSON_ID_LOWER,
        studentId: STUDENT_ID_LOWER,
        amount: 25,
        reason: 'Faol ishtirok',
      };

      const expectedCanonical =
        '{"v":1,"entryType":"EARN","lessonId":"11111111-2222-4333-8444-555555555555","studentId":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","amount":25,"reason":"Faol ishtirok"}';
      const expectedHash = crypto
        .createHash('sha256')
        .update(expectedCanonical, 'utf8')
        .digest('hex');

      expect(serializeCanonicalCoinLedgerPayload(payload)).toBe(expectedCanonical);
      const digest = computeCoinLedgerPayloadHash(payload);
      expect(digest).toBe(expectedHash);
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
      expect(computeCoinLedgerPayloadHash(payload)).toBe(digest);
    });

    it('produces identical hashes regardless of object property order', () => {
      const payloadA: CoinLedgerIdempotencyPayload = {
        entryType: 'EARN',
        lessonId: LESSON_ID_LOWER,
        studentId: STUDENT_ID_LOWER,
        amount: 10,
        reason: 'Uy vazifasi',
      };
      const payloadB: CoinLedgerIdempotencyPayload = {
        reason: 'Uy vazifasi',
        amount: 10,
        studentId: STUDENT_ID_LOWER,
        lessonId: LESSON_ID_LOWER,
        entryType: 'EARN',
      };

      expect(computeCoinLedgerPayloadHash(payloadA)).toBe(computeCoinLedgerPayloadHash(payloadB));
    });

    it('normalizes UUID case to lowercase', () => {
      const lowerHash = computeCoinLedgerPayloadHash({
        entryType: 'EARN',
        lessonId: LESSON_ID_LOWER,
        studentId: STUDENT_ID_LOWER,
        amount: 0,
      });
      const upperHash = computeCoinLedgerPayloadHash({
        entryType: 'EARN',
        lessonId: LESSON_ID_UPPER,
        studentId: STUDENT_ID_UPPER,
        amount: 0,
      });

      expect(upperHash).toBe(lowerHash);
    });

    it('distinguishes operation types (EARN vs EARN_CORRECTION)', () => {
      const earnHash = computeCoinLedgerPayloadHash({
        entryType: 'EARN',
        lessonId: LESSON_ID_LOWER,
        studentId: STUDENT_ID_LOWER,
        amount: 10,
      });
      const correctionHash = computeCoinLedgerPayloadHash({
        entryType: 'EARN_CORRECTION',
        lessonId: LESSON_ID_LOWER,
        studentId: STUDENT_ID_LOWER,
        amountDelta: 10,
      });

      expect(earnHash).not.toBe(correctionHash);
    });

    it('distinguishes different lessonId, studentId, and amount/amountDelta values', () => {
      const baseEarn = computeCoinLedgerPayloadHash({
        entryType: 'EARN',
        lessonId: LESSON_ID_LOWER,
        studentId: STUDENT_ID_LOWER,
        amount: 15,
      });

      expect(
        computeCoinLedgerPayloadHash({
          entryType: 'EARN',
          lessonId: OTHER_LESSON_ID,
          studentId: STUDENT_ID_LOWER,
          amount: 15,
        }),
      ).not.toBe(baseEarn);

      expect(
        computeCoinLedgerPayloadHash({
          entryType: 'EARN',
          lessonId: LESSON_ID_LOWER,
          studentId: OTHER_STUDENT_ID,
          amount: 15,
        }),
      ).not.toBe(baseEarn);

      expect(
        computeCoinLedgerPayloadHash({
          entryType: 'EARN',
          lessonId: LESSON_ID_LOWER,
          studentId: STUDENT_ID_LOWER,
          amount: 16,
        }),
      ).not.toBe(baseEarn);

      const corrPlus = computeCoinLedgerPayloadHash({
        entryType: 'EARN_CORRECTION',
        lessonId: LESSON_ID_LOWER,
        studentId: STUDENT_ID_LOWER,
        amountDelta: 5,
      });
      const corrMinus = computeCoinLedgerPayloadHash({
        entryType: 'EARN_CORRECTION',
        lessonId: LESSON_ID_LOWER,
        studentId: STUDENT_ID_LOWER,
        amountDelta: -5,
      });
      expect(corrPlus).not.toBe(corrMinus);
    });

    it('normalizes absent, null, empty, and whitespace-only reasons identically and distinguishes different reasons', () => {
      const hashAbsent = computeCoinLedgerPayloadHash({
        entryType: 'EARN',
        lessonId: LESSON_ID_LOWER,
        studentId: STUDENT_ID_LOWER,
        amount: 10,
      });
      const hashNull = computeCoinLedgerPayloadHash({
        entryType: 'EARN',
        lessonId: LESSON_ID_LOWER,
        studentId: STUDENT_ID_LOWER,
        amount: 10,
        reason: null,
      });
      const hashEmpty = computeCoinLedgerPayloadHash({
        entryType: 'EARN',
        lessonId: LESSON_ID_LOWER,
        studentId: STUDENT_ID_LOWER,
        amount: 10,
        reason: '',
      });
      const hashSpaces = computeCoinLedgerPayloadHash({
        entryType: 'EARN',
        lessonId: LESSON_ID_LOWER,
        studentId: STUDENT_ID_LOWER,
        amount: 10,
        reason: '   \t ',
      });

      expect(hashNull).toBe(hashAbsent);
      expect(hashEmpty).toBe(hashAbsent);
      expect(hashSpaces).toBe(hashAbsent);

      const hashTrimmedA = computeCoinLedgerPayloadHash({
        entryType: 'EARN',
        lessonId: LESSON_ID_LOWER,
        studentId: STUDENT_ID_LOWER,
        amount: 10,
        reason: '  Yaxshi javob  ',
      });
      const hashTrimmedB = computeCoinLedgerPayloadHash({
        entryType: 'EARN',
        lessonId: LESSON_ID_LOWER,
        studentId: STUDENT_ID_LOWER,
        amount: 10,
        reason: 'Yaxshi javob',
      });
      const hashOtherReason = computeCoinLedgerPayloadHash({
        entryType: 'EARN',
        lessonId: LESSON_ID_LOWER,
        studentId: STUDENT_ID_LOWER,
        amount: 10,
        reason: 'Boshqa sabab',
      });

      expect(hashTrimmedA).toBe(hashTrimmedB);
      expect(hashTrimmedA).not.toBe(hashAbsent);
      expect(hashTrimmedA).not.toBe(hashOtherReason);
    });

    it('rejects invalid payloads including negative EARN, zero correction delta, and extra properties', () => {
      expect(() =>
        computeCoinLedgerPayloadHash({
          entryType: 'EARN',
          lessonId: LESSON_ID_LOWER,
          studentId: STUDENT_ID_LOWER,
          amount: -1,
        }),
      ).toThrowError(CoinLedgerIdempotencyError);

      expect(() =>
        computeCoinLedgerPayloadHash({
          entryType: 'EARN_CORRECTION',
          lessonId: LESSON_ID_LOWER,
          studentId: STUDENT_ID_LOWER,
          amountDelta: 0,
        }),
      ).toThrowError(CoinLedgerIdempotencyError);

      expect(() =>
        computeCoinLedgerPayloadHash({
          entryType: 'EARN',
          lessonId: LESSON_ID_LOWER,
          studentId: STUDENT_ID_LOWER,
          amount: 10,
          teacherId: '11111111-1111-4111-8111-111111111111',
        } as unknown as CoinLedgerIdempotencyPayload),
      ).toThrowError(CoinLedgerIdempotencyError);
    });
  });
});
