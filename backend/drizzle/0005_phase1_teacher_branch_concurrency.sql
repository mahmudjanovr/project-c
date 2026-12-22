-- Phase 1 Remediation H1: Serialize teacher branch changes and group teacher assignments
-- Lock namespace 1001 (teacher_id) prevents concurrent UPDATE users + INSERT group_teacher_assignments races.

CREATE OR REPLACE FUNCTION enforce_user_branch_integrity()
RETURNS trigger AS $$
BEGIN
  IF OLD.role = 'TEACHER' AND (
    NEW.role IS DISTINCT FROM OLD.role
    OR NEW.branch_id IS DISTINCT FROM OLD.branch_id
  ) THEN
    PERFORM pg_advisory_xact_lock(1001, hashtext(OLD.id::text));

    IF EXISTS (
      SELECT 1
      FROM group_teacher_assignments gta
      JOIN groups g ON g.id = gta.group_id
      WHERE gta.teacher_id = OLD.id
        AND (gta.effective_to IS NULL OR gta.effective_to > now())
        AND (NEW.role <> 'TEACHER' OR g.branch_id IS DISTINCT FROM NEW.branch_id)
    ) THEN
      RAISE EXCEPTION 'Cannot change teacher branch or role while active or future group assignments exist in another branch'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION enforce_gta_rules()
RETURNS trigger AS $$
DECLARE
  v_role user_role;
  v_teacher_branch_id UUID;
  v_group_branch_id UUID;
BEGIN
  IF TG_OP = 'INSERT' THEN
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
