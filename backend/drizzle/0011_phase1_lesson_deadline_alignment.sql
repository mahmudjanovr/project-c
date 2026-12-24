-- Phase 1 Alignment: Lesson lock deadline = scheduled_end_at + INTERVAL '24 hours'
-- Replaces calendar-day (end of lesson_date + 1) deadline with exact 24-hour TIMESTAMPTZ
-- elapsed window after OLD.scheduled_end_at. At now() >= deadline, the lesson is locked.
-- Preserves all immutability, terminal-status, and 1003(group_id) concurrency invariants.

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
