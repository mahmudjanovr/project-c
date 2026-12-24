-- Phase 1 Remediation F-H1 + F-M3:
-- 1. Acquire 1003(group_id) in BEFORE INSERT OR UPDATE(time) on lessons (prevents F-H1 write-skew
--    against concurrent GTA/GM inserts and same-group lessons GiST 40P01 deadlocks).
-- 2. Short-circuit status-only UPDATE lessons in check_lesson_overlaps() and keep defensive
--    re-entrant 1003(group_id) before 1001(teacher_id) -> 1002(student_id).
-- 3. Enforce 1003(group_id) -> 1002(student_id) in BEFORE INSERT on group_memberships.
-- 4. Short-circuit pure interval-shrinking UPDATE group_memberships closes in
--    check_gm_lesson_overlaps() (eliminates unnecessary 1002 lock & scan, prevents 1002 -> 1003).
-- 5. Provide deterministic SECURITY INVOKER lock_group_lesson_batch() helper for multi-lesson
--    route transactions (1003 -> 1001 asc UUID -> 1002 asc UUID).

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

    v_lock_deadline := ((OLD.lesson_date + 2)::timestamp AT TIME ZONE 'Asia/Tashkent');
    IF now() >= v_lock_deadline THEN
      IF NEW.status IS DISTINCT FROM OLD.status
         OR NEW.scheduled_start_at IS DISTINCT FROM OLD.scheduled_start_at
         OR NEW.scheduled_end_at IS DISTINCT FROM OLD.scheduled_end_at THEN
        RAISE EXCEPTION 'Lesson is locked after end of lesson_date + 1 (Asia/Tashkent)'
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

DROP TRIGGER IF EXISTS lessons_enforce_rules ON lessons;
CREATE TRIGGER lessons_enforce_rules
  BEFORE INSERT OR UPDATE ON lessons
  FOR EACH ROW
  EXECUTE FUNCTION enforce_lesson_rules();

CREATE OR REPLACE FUNCTION check_lesson_overlaps()
RETURNS trigger AS $$
DECLARE
  v_teacher_id UUID;
  v_student_id UUID;
  v_lesson_range TSTZRANGE;
BEGIN
  IF NEW.status IN ('CANCELLED', 'RESCHEDULED') THEN
    RETURN NEW;
  END IF;

  -- Status-only transitions between active statuses with unchanged group/interval
  -- cannot introduce a new lesson overlap.
  IF TG_OP = 'UPDATE'
     AND NEW.group_id IS NOT DISTINCT FROM OLD.group_id
     AND NEW.scheduled_start_at IS NOT DISTINCT FROM OLD.scheduled_start_at
     AND NEW.scheduled_end_at IS NOT DISTINCT FROM OLD.scheduled_end_at
     AND OLD.status NOT IN ('CANCELLED', 'RESCHEDULED') THEN
    RETURN NEW;
  END IF;

  -- Defensive re-entrant group lock (already acquired in BEFORE trigger on normal path)
  PERFORM pg_advisory_xact_lock(1003, hashtext(NEW.group_id::text));

  v_lesson_range := tstzrange(NEW.scheduled_start_at, NEW.scheduled_end_at, '[)');

  -- Lock & verify all teachers assigned to NEW.group_id overlapping this lesson
  FOR v_teacher_id IN
    SELECT DISTINCT gta.teacher_id
    FROM group_teacher_assignments gta
    WHERE gta.group_id = NEW.group_id
      AND tstzrange(gta.effective_from, COALESCE(gta.effective_to, 'infinity'::timestamptz), '[)') && v_lesson_range
    ORDER BY gta.teacher_id
  LOOP
    PERFORM pg_advisory_xact_lock(1001, hashtext(v_teacher_id::text));

    IF EXISTS (
      SELECT 1
      FROM group_teacher_assignments gta2
      JOIN lessons l2 ON l2.group_id = gta2.group_id
      WHERE gta2.teacher_id = v_teacher_id
        AND l2.id <> NEW.id
        AND l2.status NOT IN ('CANCELLED', 'RESCHEDULED')
        AND tstzrange(l2.scheduled_start_at, l2.scheduled_end_at, '[)') && v_lesson_range
        AND tstzrange(gta2.effective_from, COALESCE(gta2.effective_to, 'infinity'::timestamptz), '[)')
            && tstzrange(l2.scheduled_start_at, l2.scheduled_end_at, '[)')
    ) THEN
      RAISE EXCEPTION 'TEACHER_LESSON_OVERLAP' USING ERRCODE = '23P01';
    END IF;
  END LOOP;

  -- Lock & verify all students enrolled in NEW.group_id overlapping this lesson
  FOR v_student_id IN
    SELECT DISTINCT gm.student_id
    FROM group_memberships gm
    WHERE gm.group_id = NEW.group_id
      AND tstzrange(gm.effective_from, COALESCE(gm.effective_to, 'infinity'::timestamptz), '[)') && v_lesson_range
    ORDER BY gm.student_id
  LOOP
    PERFORM pg_advisory_xact_lock(1002, hashtext(v_student_id::text));

    IF EXISTS (
      SELECT 1
      FROM group_memberships gm2
      JOIN lessons l2 ON l2.group_id = gm2.group_id
      WHERE gm2.student_id = v_student_id
        AND l2.id <> NEW.id
        AND l2.status NOT IN ('CANCELLED', 'RESCHEDULED')
        AND tstzrange(l2.scheduled_start_at, l2.scheduled_end_at, '[)') && v_lesson_range
        AND tstzrange(gm2.effective_from, COALESCE(gm2.effective_to, 'infinity'::timestamptz), '[)')
            && tstzrange(l2.scheduled_start_at, l2.scheduled_end_at, '[)')
    ) THEN
      RAISE EXCEPTION 'STUDENT_LESSON_OVERLAP' USING ERRCODE = '23P01';
    END IF;
  END LOOP;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION enforce_gm_rules()
RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Preserve 1003 (group_id) -> 1002 (student_id) lock hierarchy and prevent F-H1 write-skew
    PERFORM pg_advisory_xact_lock(1003, hashtext(NEW.group_id::text));
    PERFORM pg_advisory_xact_lock(1002, hashtext(NEW.student_id::text));

    IF NEW.effective_from < tashkent_today_start() THEN
      RAISE EXCEPTION 'Backdating membership is prohibited' USING ERRCODE = '23514';
    END IF;
    IF NEW.effective_to IS NOT NULL AND NEW.effective_to < now() THEN
      RAISE EXCEPTION 'effective_to cannot be in the past' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.effective_to IS NOT NULL THEN
      RAISE EXCEPTION 'Closed membership cannot be modified' USING ERRCODE = '55000';
    END IF;
    IF NEW.branch_id IS DISTINCT FROM OLD.branch_id
       OR NEW.student_id IS DISTINCT FROM OLD.student_id
       OR NEW.group_id IS DISTINCT FROM OLD.group_id
       OR NEW.subject_id IS DISTINCT FROM OLD.subject_id
       OR NEW.effective_from IS DISTINCT FROM OLD.effective_from
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Only closing effective_to is allowed on membership' USING ERRCODE = '55000';
    END IF;
    IF NEW.effective_to IS NULL THEN
      RAISE EXCEPTION 'Only closing effective_to is allowed on membership' USING ERRCODE = '55000';
    END IF;
    IF NEW.effective_to < now() THEN
      RAISE EXCEPTION 'effective_to cannot be in the past' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION check_gm_lesson_overlaps()
RETURNS trigger AS $$
DECLARE
  v_mem_range TSTZRANGE;
BEGIN
  -- Shrinking an open interval [effective_from, infinity) to [effective_from, effective_to)
  -- with unchanged branch/group/student/subject/effective_from can never introduce a new overlap.
  -- Skipping 1002(student_id) here also prevents 1002 -> 1003 lock-order inversions.
  IF TG_OP = 'UPDATE'
     AND NEW.branch_id IS NOT DISTINCT FROM OLD.branch_id
     AND NEW.group_id IS NOT DISTINCT FROM OLD.group_id
     AND NEW.student_id IS NOT DISTINCT FROM OLD.student_id
     AND NEW.subject_id IS NOT DISTINCT FROM OLD.subject_id
     AND NEW.effective_from IS NOT DISTINCT FROM OLD.effective_from
     AND OLD.effective_to IS NULL
     AND NEW.effective_to IS NOT NULL THEN
    RETURN NEW;
  END IF;

  PERFORM pg_advisory_xact_lock(1002, hashtext(NEW.student_id::text));
  v_mem_range := tstzrange(NEW.effective_from, COALESCE(NEW.effective_to, 'infinity'::timestamptz), '[)');

  IF EXISTS (
    SELECT 1
    FROM lessons l1
    JOIN group_memberships gm2
      ON gm2.student_id = NEW.student_id
     AND gm2.id <> NEW.id
    JOIN lessons l2
      ON l2.group_id = gm2.group_id
    WHERE l1.group_id = NEW.group_id
      AND l1.status NOT IN ('CANCELLED', 'RESCHEDULED')
      AND l2.status NOT IN ('CANCELLED', 'RESCHEDULED')
      AND l1.id <> l2.id
      AND tstzrange(l1.scheduled_start_at, l1.scheduled_end_at, '[)') && v_mem_range
      AND tstzrange(l2.scheduled_start_at, l2.scheduled_end_at, '[)')
          && tstzrange(gm2.effective_from, COALESCE(gm2.effective_to, 'infinity'::timestamptz), '[)')
      AND tstzrange(l1.scheduled_start_at, l1.scheduled_end_at, '[)')
          && tstzrange(l2.scheduled_start_at, l2.scheduled_end_at, '[)')
  ) THEN
    RAISE EXCEPTION 'STUDENT_LESSON_OVERLAP' USING ERRCODE = '23P01';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION lock_group_lesson_batch(
  p_group_id UUID,
  p_batch_start TIMESTAMPTZ,
  p_batch_end TIMESTAMPTZ
) RETURNS void AS $$
DECLARE
  v_batch_range TSTZRANGE;
  v_teacher_id UUID;
  v_student_id UUID;
BEGIN
  PERFORM pg_advisory_xact_lock(1003, hashtext(p_group_id::text));

  IF p_batch_start IS NULL OR p_batch_end IS NULL OR p_batch_start >= p_batch_end THEN
    RETURN;
  END IF;

  v_batch_range := tstzrange(p_batch_start, p_batch_end, '[)');

  FOR v_teacher_id IN
    SELECT DISTINCT gta.teacher_id
      FROM group_teacher_assignments gta
     WHERE gta.group_id = p_group_id
       AND tstzrange(gta.effective_from, COALESCE(gta.effective_to, 'infinity'::timestamptz), '[)')
           && v_batch_range
     ORDER BY gta.teacher_id ASC
  LOOP
    PERFORM pg_advisory_xact_lock(1001, hashtext(v_teacher_id::text));
  END LOOP;

  FOR v_student_id IN
    SELECT DISTINCT gm.student_id
      FROM group_memberships gm
     WHERE gm.group_id = p_group_id
       AND tstzrange(gm.effective_from, COALESCE(gm.effective_to, 'infinity'::timestamptz), '[)')
           && v_batch_range
     ORDER BY gm.student_id ASC
  LOOP
    PERFORM pg_advisory_xact_lock(1002, hashtext(v_student_id::text));
  END LOOP;
END;
$$ LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp;
