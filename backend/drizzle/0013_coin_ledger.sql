-- Coin Ledger Database Foundation (Migration 0013)
-- Establishes append-only coin_ledger_entries table (EARN and EARN_CORRECTION only; no SPEND/REFUND),
-- provenance FKs, idempotency uniqueness, deadline/integrity triggers, and append-only protection
-- while preserving the strict 1003(group_id) -> 1001(teacher_id) -> 1002(student_id) advisory-lock DAG.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'coin_ledger_entry_type') THEN
    CREATE TYPE coin_ledger_entry_type AS ENUM (
      'EARN',
      'EARN_CORRECTION'
    );
  END IF;
END
$$;

-- Enable composite FK (attendance_id, branch_id, group_id, lesson_id, student_id)
-- -> attendance(id, branch_id, group_id, lesson_id, student_id)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'attendance_provenance_unique'
  ) THEN
    ALTER TABLE attendance
      ADD CONSTRAINT attendance_provenance_unique
      UNIQUE (id, branch_id, group_id, lesson_id, student_id);
  END IF;
END
$$;

-- Note on student FK:
-- coin_ledger_entries.student_id intentionally references students(id) (NOT students(branch_id, id))
-- so historical ledger records retain their original branch_id and group_id provenance without
-- blocking future cross-branch student transfers. Full branch/group/lesson/student/attendance
-- consistency is enforced by coin_ledger_attendance_fk, coin_ledger_group_branch_fk,
-- and coin_ledger_lesson_group_fk.
CREATE TABLE IF NOT EXISTS coin_ledger_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_type coin_ledger_entry_type NOT NULL,
  branch_id UUID NOT NULL,
  group_id UUID NOT NULL,
  lesson_id UUID NOT NULL,
  student_id UUID NOT NULL REFERENCES students(id) ON DELETE RESTRICT,
  attendance_id UUID NOT NULL,
  teacher_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  amount_delta INTEGER NOT NULL,
  parent_entry_id UUID NULL,
  idempotency_key TEXT NOT NULL,
  request_payload_hash TEXT NOT NULL,
  reason TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT coin_ledger_entry_amount_parent_check CHECK (
    (entry_type = 'EARN' AND parent_entry_id IS NULL AND amount_delta >= 0)
    OR (entry_type = 'EARN_CORRECTION' AND parent_entry_id IS NOT NULL AND amount_delta <> 0)
  ),
  CONSTRAINT coin_ledger_no_self_parent_check CHECK (
    parent_entry_id IS NULL OR parent_entry_id <> id
  ),
  CONSTRAINT coin_ledger_idempotency_key_check CHECK (
    char_length(btrim(idempotency_key)) BETWEEN 1 AND 128
  ),
  CONSTRAINT coin_ledger_payload_hash_check CHECK (
    char_length(btrim(request_payload_hash)) BETWEEN 16 AND 128
  ),
  CONSTRAINT coin_ledger_reason_check CHECK (
    reason IS NULL OR char_length(btrim(reason)) BETWEEN 1 AND 500
  ),
  CONSTRAINT coin_ledger_teacher_idempotency_unique UNIQUE (teacher_id, idempotency_key),
  CONSTRAINT coin_ledger_provenance_unique UNIQUE (
    id, branch_id, group_id, lesson_id, student_id, attendance_id
  ),
  CONSTRAINT coin_ledger_parent_fk FOREIGN KEY (
    parent_entry_id, branch_id, group_id, lesson_id, student_id, attendance_id
  ) REFERENCES coin_ledger_entries (
    id, branch_id, group_id, lesson_id, student_id, attendance_id
  ) ON DELETE RESTRICT,
  CONSTRAINT coin_ledger_group_branch_fk FOREIGN KEY (branch_id, group_id)
    REFERENCES groups(branch_id, id) ON DELETE RESTRICT,
  CONSTRAINT coin_ledger_lesson_group_fk FOREIGN KEY (group_id, lesson_id)
    REFERENCES lessons(group_id, id) ON DELETE RESTRICT,
  CONSTRAINT coin_ledger_attendance_fk FOREIGN KEY (
    attendance_id, branch_id, group_id, lesson_id, student_id
  ) REFERENCES attendance (
    id, branch_id, group_id, lesson_id, student_id
  ) ON DELETE RESTRICT
);

-- At most one original EARN entry per (lesson_id, student_id)
CREATE UNIQUE INDEX IF NOT EXISTS coin_ledger_one_earn_per_lesson_student
  ON coin_ledger_entries (lesson_id, student_id)
  WHERE (entry_type = 'EARN');

CREATE INDEX IF NOT EXISTS idx_coin_ledger_student_group
  ON coin_ledger_entries (student_id, group_id);

CREATE INDEX IF NOT EXISTS idx_coin_ledger_lesson_student
  ON coin_ledger_entries (lesson_id, student_id);

CREATE INDEX IF NOT EXISTS idx_coin_ledger_branch_id
  ON coin_ledger_entries (branch_id);

CREATE INDEX IF NOT EXISTS idx_coin_ledger_parent_entry_id
  ON coin_ledger_entries (parent_entry_id)
  WHERE parent_entry_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_coin_ledger_teacher_id
  ON coin_ledger_entries (teacher_id);

-- Append-only mutation triggers: block ordinary UPDATE, DELETE, and TRUNCATE statements.
-- Hard enforcement applies to the non-superuser runtime role (educore_app), which also has
-- UPDATE/DELETE/TRUNCATE privileges revoked in migrate.ts; PostgreSQL superusers and table
-- owners can disable or bypass triggers and are outside this protection boundary.
CREATE OR REPLACE FUNCTION prevent_coin_ledger_mutation()
RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'coin_ledger_entries is append-only: % is prohibited', TG_OP
    USING ERRCODE = '55000';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS coin_ledger_no_update_delete ON coin_ledger_entries;
CREATE TRIGGER coin_ledger_no_update_delete
  BEFORE UPDATE OR DELETE ON coin_ledger_entries
  FOR EACH ROW
  EXECUTE FUNCTION prevent_coin_ledger_mutation();

DROP TRIGGER IF EXISTS coin_ledger_no_truncate ON coin_ledger_entries;
CREATE TRIGGER coin_ledger_no_truncate
  BEFORE TRUNCATE ON coin_ledger_entries
  FOR EACH STATEMENT
  EXECUTE FUNCTION prevent_coin_ledger_mutation();

-- Business integrity, deadline, teacher scope, and correction consistency enforcement
CREATE OR REPLACE FUNCTION enforce_coin_ledger_rules()
RETURNS trigger AS $$
DECLARE
  v_lesson_group_id UUID;
  v_scheduled_end_at TIMESTAMPTZ;
  v_lesson_status lesson_status;
  v_att_id UUID;
  v_att_branch_id UUID;
  v_att_group_id UUID;
  v_att_lesson_id UUID;
  v_att_student_id UUID;
  v_teacher_role user_role;
  v_teacher_branch_id UUID;
  v_teacher_active BOOLEAN;
  v_parent_type coin_ledger_entry_type;
  v_parent_branch_id UUID;
  v_parent_group_id UUID;
  v_parent_lesson_id UUID;
  v_parent_student_id UUID;
  v_parent_attendance_id UUID;
  v_current_effective_amount BIGINT;
BEGIN
  -- Preserve strict 1003(group_id) -> 1001(teacher_id) -> 1002(student_id) advisory-lock DAG.
  -- Serializes against concurrent lesson CANCELLED/RESCHEDULED transitions (1003),
  -- teacher role/branch updates (1001), and concurrent EARN/correction writes (1002).
  PERFORM pg_advisory_xact_lock(1003, hashtext(NEW.group_id::text));
  PERFORM pg_advisory_xact_lock(1001, hashtext(NEW.teacher_id::text));
  PERFORM pg_advisory_xact_lock(1002, hashtext(NEW.student_id::text));

  -- 1. Verify lesson exists, belongs to NEW.group_id, has valid status, and is before deadline
  SELECT group_id, scheduled_end_at, status
    INTO v_lesson_group_id, v_scheduled_end_at, v_lesson_status
    FROM lessons
   WHERE id = NEW.lesson_id;

  IF v_lesson_group_id IS NULL OR v_lesson_group_id IS DISTINCT FROM NEW.group_id THEN
    RAISE EXCEPTION 'COIN_LEDGER_LESSON_GROUP_MISMATCH' USING ERRCODE = '23514';
  END IF;

  IF v_lesson_status IN ('CANCELLED', 'RESCHEDULED') THEN
    RAISE EXCEPTION 'Coin EARN is not permitted for % lesson', v_lesson_status
      USING ERRCODE = '23514';
  END IF;

  -- Exclusive boundary: operations at or after scheduled_end_at + 24 hours are prohibited.
  -- Uses clock_timestamp() after acquiring 1003 -> 1001 -> 1002 locks so transactions opened
  -- before the deadline cannot bypass the lock after real wall-clock time crosses it.
  IF clock_timestamp() >= v_scheduled_end_at + INTERVAL '24 hours' THEN
    RAISE EXCEPTION 'Coin ledger is locked at scheduled_end_at + 24 hours'
      USING ERRCODE = '55000';
  END IF;

  -- 2. Verify corresponding attendance record exists and matches provenance
  -- All four attendance statuses (PRESENT, ABSENT, LATE, EXCUSED) are valid for EARN.
  SELECT id, branch_id, group_id, lesson_id, student_id
    INTO v_att_id, v_att_branch_id, v_att_group_id, v_att_lesson_id, v_att_student_id
    FROM attendance
   WHERE id = NEW.attendance_id;

  IF v_att_id IS NULL THEN
    RAISE EXCEPTION 'COIN_LEDGER_ATTENDANCE_REQUIRED' USING ERRCODE = '23514';
  END IF;

  IF v_att_branch_id IS DISTINCT FROM NEW.branch_id
     OR v_att_group_id IS DISTINCT FROM NEW.group_id
     OR v_att_lesson_id IS DISTINCT FROM NEW.lesson_id
     OR v_att_student_id IS DISTINCT FROM NEW.student_id THEN
    RAISE EXCEPTION 'COIN_LEDGER_ATTENDANCE_PROVENANCE_MISMATCH' USING ERRCODE = '23514';
  END IF;

  -- 3. Verify actor is an active TEACHER in the same branch
  SELECT role, branch_id, is_active
    INTO v_teacher_role, v_teacher_branch_id, v_teacher_active
    FROM users
   WHERE id = NEW.teacher_id;

  IF v_teacher_role IS NULL OR v_teacher_active IS NOT TRUE THEN
    RAISE EXCEPTION 'COIN_LEDGER_TEACHER_INACTIVE_OR_MISSING' USING ERRCODE = '23514';
  END IF;

  IF v_teacher_role <> 'TEACHER' THEN
    RAISE EXCEPTION 'Only TEACHER may issue coin EARN entries' USING ERRCODE = '23514';
  END IF;

  IF v_teacher_branch_id IS DISTINCT FROM NEW.branch_id THEN
    RAISE EXCEPTION 'CROSS_BRANCH_COIN_LEDGER_TEACHER' USING ERRCODE = '23514';
  END IF;

  -- 3b. Verify teacher has an active assignment to NEW.group_id at current wall-clock time.
  -- Serialized with concurrent group_teacher_assignments INSERT/UPDATE via 1003(group_id) (migration 0008).
  PERFORM 1
    FROM group_teacher_assignments gta
   WHERE gta.group_id = NEW.group_id
     AND gta.teacher_id = NEW.teacher_id
     AND gta.effective_from <= clock_timestamp()
     AND (gta.effective_to IS NULL OR gta.effective_to > clock_timestamp())
   LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'COIN_LEDGER_TEACHER_NOT_ASSIGNED_TO_GROUP' USING ERRCODE = '23514';
  END IF;

  -- 4. For EARN_CORRECTION, verify parent is an original EARN with matching provenance
  --    and that the resulting effective amount for (lesson_id, student_id) remains >= 0.
  IF NEW.entry_type = 'EARN_CORRECTION' THEN
    SELECT entry_type, branch_id, group_id, lesson_id, student_id, attendance_id
      INTO v_parent_type, v_parent_branch_id, v_parent_group_id,
           v_parent_lesson_id, v_parent_student_id, v_parent_attendance_id
      FROM coin_ledger_entries
     WHERE id = NEW.parent_entry_id;

    IF v_parent_type IS NULL THEN
      RAISE EXCEPTION 'COIN_LEDGER_PARENT_NOT_FOUND' USING ERRCODE = '23514';
    END IF;

    IF v_parent_type <> 'EARN' THEN
      RAISE EXCEPTION 'Correction must reference an original EARN entry'
        USING ERRCODE = '23514';
    END IF;

    IF v_parent_branch_id IS DISTINCT FROM NEW.branch_id
       OR v_parent_group_id IS DISTINCT FROM NEW.group_id
       OR v_parent_lesson_id IS DISTINCT FROM NEW.lesson_id
       OR v_parent_student_id IS DISTINCT FROM NEW.student_id
       OR v_parent_attendance_id IS DISTINCT FROM NEW.attendance_id THEN
      RAISE EXCEPTION 'COIN_LEDGER_CORRECTION_PROVENANCE_MISMATCH'
        USING ERRCODE = '23514';
    END IF;

    SELECT COALESCE(SUM(amount_delta), 0)
      INTO v_current_effective_amount
      FROM coin_ledger_entries
     WHERE id = NEW.parent_entry_id
        OR parent_entry_id = NEW.parent_entry_id;

    IF v_current_effective_amount + NEW.amount_delta < 0 THEN
      RAISE EXCEPTION 'Effective EARN amount cannot become negative (current: %, delta: %)',
        v_current_effective_amount, NEW.amount_delta
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS coin_ledger_enforce_rules ON coin_ledger_entries;
CREATE TRIGGER coin_ledger_enforce_rules
  BEFORE INSERT ON coin_ledger_entries
  FOR EACH ROW
  EXECUTE FUNCTION enforce_coin_ledger_rules();
