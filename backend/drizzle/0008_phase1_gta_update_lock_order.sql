-- Phase 1 Remediation H1: Enforce strict 1003 (group_id) -> 1001 (teacher_id) -> 1002 (student_id)
-- lock ordering on group_teacher_assignments UPDATEs (including closePrevious: true reassignments).
--
-- Previously, UPDATE group_teacher_assignments acquired no 1003(group_id) lock in enforce_gta_rules(),
-- while AFTER UPDATE check_gta_lesson_overlaps() acquired 1001(old_teacher_id). When followed by
-- INSERT group_teacher_assignments in the same transaction (closePrevious: true), this inverted the
-- 1003 -> 1001 lock hierarchy (1001 -> 1003 -> 1001), risking 40P01 deadlocks.
--
-- Fix:
-- 1. Acquire 1003(OLD.group_id) at the start of enforce_gta_rules() on UPDATE.
-- 2. In check_gta_lesson_overlaps(), short-circuit pure interval-shrinking closes
--    (OLD.effective_to IS NULL -> NEW.effective_to IS NOT NULL with immutable group/teacher/effective_from),
--    since shrinking an assignment interval can never introduce a new lesson overlap.

CREATE OR REPLACE FUNCTION enforce_gta_rules()
RETURNS trigger AS $$
DECLARE
  v_role user_role;
  v_teacher_branch_id UUID;
  v_group_branch_id UUID;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Serialize per group before GiST exclusion check (prevents 40P01 deadlocks on gta_one_active_teacher_per_group)
    PERFORM pg_advisory_xact_lock(1003, hashtext(NEW.group_id::text));
    -- Then serialize per teacher (consistent with 1003 -> 1001 -> 1002 DAG)
    PERFORM pg_advisory_xact_lock(1001, hashtext(NEW.teacher_id::text));

    SELECT role, branch_id INTO v_role, v_teacher_branch_id
    FROM users
    WHERE id = NEW.teacher_id;

    IF v_role IS DISTINCT FROM 'TEACHER' THEN
      RAISE EXCEPTION 'Assigned user must have role TEACHER' USING ERRCODE = '23514';
    END IF;

    SELECT branch_id INTO v_group_branch_id
    FROM groups
    WHERE id = NEW.group_id;

    IF v_teacher_branch_id IS NULL OR v_teacher_branch_id IS DISTINCT FROM v_group_branch_id THEN
      RAISE EXCEPTION 'CROSS_BRANCH_TEACHER_ASSIGNMENT: Teacher must belong to the same branch as the group'
        USING ERRCODE = '23514';
    END IF;

    IF NEW.effective_from < tashkent_today_start() THEN
      RAISE EXCEPTION 'Backdating teacher assignment is prohibited' USING ERRCODE = '23514';
    END IF;
    IF NEW.effective_to IS NOT NULL AND NEW.effective_to < now() THEN
      RAISE EXCEPTION 'effective_to cannot be in the past' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    -- Preserve 1003 (group_id) -> 1001 (teacher_id) lock hierarchy on assignment close / reassignment
    PERFORM pg_advisory_xact_lock(1003, hashtext(OLD.group_id::text));

    IF OLD.effective_to IS NOT NULL THEN
      RAISE EXCEPTION 'Closed teacher assignment cannot be modified' USING ERRCODE = '55000';
    END IF;
    IF NEW.group_id IS DISTINCT FROM OLD.group_id
       OR NEW.teacher_id IS DISTINCT FROM OLD.teacher_id
       OR NEW.effective_from IS DISTINCT FROM OLD.effective_from
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Only closing effective_to is allowed on teacher assignment' USING ERRCODE = '55000';
    END IF;
    IF NEW.effective_to IS NULL THEN
      RAISE EXCEPTION 'Only closing effective_to is allowed on teacher assignment' USING ERRCODE = '55000';
    END IF;
    IF NEW.effective_to < now() THEN
      RAISE EXCEPTION 'effective_to cannot be in the past' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION check_gta_lesson_overlaps()
RETURNS trigger AS $$
DECLARE
  v_assign_range TSTZRANGE;
BEGIN
  -- Shrinking an open interval [effective_from, infinity) to [effective_from, effective_to)
  -- with unchanged group_id, teacher_id, and effective_from can never create a new lesson overlap.
  -- Skipping 1001(old_teacher_id) here also prevents cross-teacher lock cycles during closePrevious swaps.
  IF TG_OP = 'UPDATE'
     AND NEW.group_id IS NOT DISTINCT FROM OLD.group_id
     AND NEW.teacher_id IS NOT DISTINCT FROM OLD.teacher_id
     AND NEW.effective_from IS NOT DISTINCT FROM OLD.effective_from
     AND OLD.effective_to IS NULL
     AND NEW.effective_to IS NOT NULL THEN
    RETURN NEW;
  END IF;

  PERFORM pg_advisory_xact_lock(1001, hashtext(NEW.teacher_id::text));
  v_assign_range := tstzrange(NEW.effective_from, COALESCE(NEW.effective_to, 'infinity'::timestamptz), '[)');

  IF EXISTS (
    SELECT 1
    FROM lessons l1
    JOIN group_teacher_assignments gta2
      ON gta2.teacher_id = NEW.teacher_id
     AND gta2.id <> NEW.id
    JOIN lessons l2
      ON l2.group_id = gta2.group_id
    WHERE l1.group_id = NEW.group_id
      AND l1.status NOT IN ('CANCELLED', 'RESCHEDULED')
      AND l2.status NOT IN ('CANCELLED', 'RESCHEDULED')
      AND l1.id <> l2.id
      AND tstzrange(l1.scheduled_start_at, l1.scheduled_end_at, '[)') && v_assign_range
      AND tstzrange(l2.scheduled_start_at, l2.scheduled_end_at, '[)')
          && tstzrange(gta2.effective_from, COALESCE(gta2.effective_to, 'infinity'::timestamptz), '[)')
      AND tstzrange(l1.scheduled_start_at, l1.scheduled_end_at, '[)')
          && tstzrange(l2.scheduled_start_at, l2.scheduled_end_at, '[)')
  ) THEN
    RAISE EXCEPTION 'TEACHER_LESSON_OVERLAP' USING ERRCODE = '23P01';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
