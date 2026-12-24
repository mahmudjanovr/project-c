-- Phase 1 Attendance Database Foundation (Migration 0012)
-- Establishes attendance table, constraints, indexes, immutability/lifecycle triggers,
-- and lesson cancellation protection while preserving the strict 1003 -> 1001 -> 1002 lock DAG.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'attendance_status') THEN
    CREATE TYPE attendance_status AS ENUM (
      'PRESENT',
      'ABSENT',
      'LATE',
      'EXCUSED'
    );
  END IF;
END
$$;

-- Enable composite FK (group_id, lesson_id) -> lessons(group_id, id)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'lessons_group_id_unique'
  ) THEN
    ALTER TABLE lessons
      ADD CONSTRAINT lessons_group_id_unique UNIQUE (group_id, id);
  END IF;
END
$$;

-- Note on student FK:
-- attendance.student_id intentionally references students(id) (NOT students(branch_id, id))
-- so historical attendance records retain their original branch_id provenance without blocking
-- future cross-branch student transfers. Branch/group/student consistency is enforced by
-- attendance_group_branch_fk + attendance_lesson_group_fk + historical group_memberships overlap.
CREATE TABLE IF NOT EXISTS attendance (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  lesson_id UUID NOT NULL,
  group_id UUID NOT NULL,
  branch_id UUID NOT NULL,
  student_id UUID NOT NULL REFERENCES students(id) ON DELETE RESTRICT,
  status attendance_status NOT NULL,
  marked_by_user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT attendance_lesson_student_unique UNIQUE (lesson_id, student_id),
  CONSTRAINT attendance_group_branch_fk FOREIGN KEY (branch_id, group_id)
    REFERENCES groups(branch_id, id) ON DELETE RESTRICT,
  CONSTRAINT attendance_lesson_group_fk FOREIGN KEY (group_id, lesson_id)
    REFERENCES lessons(group_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_attendance_lesson_id ON attendance(lesson_id);
CREATE INDEX IF NOT EXISTS idx_attendance_student_group ON attendance(student_id, group_id);
CREATE INDEX IF NOT EXISTS idx_attendance_branch_id ON attendance(branch_id);

CREATE OR REPLACE FUNCTION enforce_attendance_rules()
RETURNS trigger AS $$
DECLARE
  v_lesson_group_id UUID;
  v_scheduled_start_at TIMESTAMPTZ;
  v_scheduled_end_at TIMESTAMPTZ;
  v_lesson_status lesson_status;
  v_marker_role user_role;
  v_marker_branch_id UUID;
  v_marker_active BOOLEAN;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.lesson_id IS DISTINCT FROM OLD.lesson_id
       OR NEW.group_id IS DISTINCT FROM OLD.group_id
       OR NEW.branch_id IS DISTINCT FROM OLD.branch_id
       OR NEW.student_id IS DISTINCT FROM OLD.student_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Attendance identity and provenance fields are immutable'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  -- Preserve strict 1003(group_id) -> 1001(teacher_id) -> 1002(student_id) advisory-lock DAG
  PERFORM pg_advisory_xact_lock(1003, hashtext(NEW.group_id::text));
  PERFORM pg_advisory_xact_lock(1002, hashtext(NEW.student_id::text));

  SELECT group_id, scheduled_start_at, scheduled_end_at, status
    INTO v_lesson_group_id, v_scheduled_start_at, v_scheduled_end_at, v_lesson_status
    FROM lessons
   WHERE id = NEW.lesson_id;

  IF v_lesson_group_id IS NULL OR v_lesson_group_id IS DISTINCT FROM NEW.group_id THEN
    RAISE EXCEPTION 'ATTENDANCE_LESSON_GROUP_MISMATCH' USING ERRCODE = '23514';
  END IF;

  IF v_lesson_status IN ('CANCELLED', 'RESCHEDULED') THEN
    RAISE EXCEPTION 'Attendance cannot be recorded for % lesson', v_lesson_status
      USING ERRCODE = '23514';
  END IF;

  IF now() < v_scheduled_start_at THEN
    RAISE EXCEPTION 'Attendance cannot be recorded before lesson start'
      USING ERRCODE = '23514';
  END IF;

  IF now() >= v_scheduled_end_at + INTERVAL '24 hours' THEN
    RAISE EXCEPTION 'Attendance is locked at scheduled_end_at + 24 hours'
      USING ERRCODE = '55000';
  END IF;

  -- Student eligibility: ANY actual overlap between historical group_memberships
  -- [effective_from, effective_to) and concrete lesson [scheduled_start_at, scheduled_end_at).
  -- FOR SHARE serializes against concurrent UPDATE group_memberships (FOR NO KEY UPDATE) so
  -- PostgreSQL EvalPlanQual re-evaluates the overlap predicate against the committed tuple
  -- without adding advisory locks to the F-M3 membership-close path.
  PERFORM 1
    FROM group_memberships gm
   WHERE gm.group_id = NEW.group_id
     AND gm.student_id = NEW.student_id
     AND gm.branch_id = NEW.branch_id
     AND tstzrange(gm.effective_from, COALESCE(gm.effective_to, 'infinity'::timestamptz), '[)')
         && tstzrange(v_scheduled_start_at, v_scheduled_end_at, '[)')
   ORDER BY gm.id ASC
   FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'STUDENT_NOT_ENROLLED_FOR_LESSON' USING ERRCODE = '23514';
  END IF;

  -- Marker must be an active TEACHER or BRANCH_ADMIN belonging to the same branch
  SELECT role, branch_id, is_active
    INTO v_marker_role, v_marker_branch_id, v_marker_active
    FROM users
   WHERE id = NEW.marked_by_user_id;

  IF v_marker_role IS NULL OR v_marker_active IS NOT TRUE THEN
    RAISE EXCEPTION 'ATTENDANCE_MARKER_INACTIVE_OR_MISSING' USING ERRCODE = '23514';
  END IF;

  IF v_marker_role NOT IN ('TEACHER', 'BRANCH_ADMIN') THEN
    RAISE EXCEPTION 'Only TEACHER or BRANCH_ADMIN may mark attendance'
      USING ERRCODE = '23514';
  END IF;

  IF v_marker_branch_id IS DISTINCT FROM NEW.branch_id THEN
    RAISE EXCEPTION 'CROSS_BRANCH_ATTENDANCE_MARKER' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS attendance_enforce_rules ON attendance;
CREATE TRIGGER attendance_enforce_rules
  BEFORE INSERT OR UPDATE ON attendance
  FOR EACH ROW
  EXECUTE FUNCTION enforce_attendance_rules();

DROP TRIGGER IF EXISTS attendance_no_delete ON attendance;
CREATE TRIGGER attendance_no_delete
  BEFORE DELETE ON attendance
  FOR EACH ROW
  EXECUTE FUNCTION prevent_row_delete();

-- Update enforce_lesson_rules() to:
-- 1. Serialize CANCELLED and RESCHEDULED transitions with concurrent attendance writes on 1003(group_id).
-- 2. Block transition to CANCELLED when at least one attendance record exists for the lesson.
-- 3. Continue allowing RESCHEDULED when attendance exists (preserving historical attendance).
-- 4. Keep SCHEDULED -> COMPLETED free of advisory locks and preserve all 0011 invariants.
CREATE OR REPLACE FUNCTION enforce_lesson_rules()
RETURNS trigger AS $$
DECLARE
  v_lock_deadline TIMESTAMPTZ;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status NOT IN ('CANCELLED', 'RESCHEDULED') THEN
      PERFORM pg_advisory_xact_lock(1003, hashtext(NEW.group_id::text));
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.group_id IS DISTINCT FROM OLD.group_id THEN
      RAISE EXCEPTION 'lessons.group_id is immutable' USING ERRCODE = '55000';
    END IF;
    IF NEW.lesson_date IS DISTINCT FROM OLD.lesson_date THEN
      RAISE EXCEPTION 'lessons.lesson_date is immutable' USING ERRCODE = '55000';
    END IF;

    v_lock_deadline := OLD.scheduled_end_at + INTERVAL '24 hours';
    IF now() >= v_lock_deadline THEN
      IF NEW.status IS DISTINCT FROM OLD.status
         OR NEW.scheduled_start_at IS DISTINCT FROM OLD.scheduled_start_at
         OR NEW.scheduled_end_at IS DISTINCT FROM OLD.scheduled_end_at THEN
        RAISE EXCEPTION 'Lesson is locked at scheduled_end_at + 24 hours'
          USING ERRCODE = '55000';
      END IF;
    END IF;

    IF OLD.status <> 'SCHEDULED' THEN
      IF NEW.status IS DISTINCT FROM OLD.status
         OR NEW.scheduled_start_at IS DISTINCT FROM OLD.scheduled_start_at
         OR NEW.scheduled_end_at IS DISTINCT FROM OLD.scheduled_end_at THEN
        RAISE EXCEPTION 'Lesson status % is final and cannot be changed', OLD.status
          USING ERRCODE = '55000';
      END IF;
    END IF;

    IF NEW.status IN ('CANCELLED', 'RESCHEDULED')
       AND NEW.status IS DISTINCT FROM OLD.status THEN
      PERFORM pg_advisory_xact_lock(1003, hashtext(OLD.group_id::text));

      IF NEW.status = 'CANCELLED'
         AND EXISTS (SELECT 1 FROM attendance WHERE lesson_id = OLD.id) THEN
        RAISE EXCEPTION 'Cannot cancel a lesson that already has attendance records'
          USING ERRCODE = '55000';
      END IF;
    END IF;

    IF NEW.status NOT IN ('CANCELLED', 'RESCHEDULED')
       AND (
         NEW.scheduled_start_at IS DISTINCT FROM OLD.scheduled_start_at
         OR NEW.scheduled_end_at IS DISTINCT FROM OLD.scheduled_end_at
       ) THEN
      PERFORM pg_advisory_xact_lock(1003, hashtext(NEW.group_id::text));
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
