-- Phase 1A: 4-role RBAC (remove MANAGER) and Teacher Branch Ownership

-- 1. Ensure no existing users hold obsolete MANAGER role or branchless TEACHER
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE role::text = 'MANAGER') THEN
    RAISE EXCEPTION 'Cannot migrate user_role: users with obsolete role MANAGER still exist. Reassign them before applying this migration.';
  END IF;
  IF EXISTS (SELECT 1 FROM users WHERE role::text = 'TEACHER' AND branch_id IS NULL) THEN
    RAISE EXCEPTION 'Cannot enforce TEACHER branch ownership: TEACHER users with branch_id IS NULL still exist. Assign them to a branch before applying this migration.';
  END IF;
END
$$;

-- 2. Preserve historical actor_role values in append-only audit_logs as TEXT
ALTER TABLE audit_logs
  ALTER COLUMN actor_role TYPE TEXT USING actor_role::text;

ALTER TABLE audit_logs
  DROP CONSTRAINT IF EXISTS audit_logs_actor_role_check;

ALTER TABLE audit_logs
  ADD CONSTRAINT audit_logs_actor_role_check CHECK (
    actor_role IS NULL OR char_length(btrim(actor_role)) BETWEEN 2 AND 50
  );

-- 3. Replace user_role enum with the 4 confirmed roles only
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_branch_check;

ALTER TYPE user_role RENAME TO user_role_old;

CREATE TYPE user_role AS ENUM (
  'SYSTEM_ADMIN',
  'TOP_MANAGER',
  'BRANCH_ADMIN',
  'TEACHER'
);

ALTER TABLE users
  ALTER COLUMN role TYPE user_role USING role::text::user_role;

DROP TYPE user_role_old;

-- 4. Enforce branch ownership for both BRANCH_ADMIN and TEACHER; global roles have NULL branch_id
ALTER TABLE users
  ADD CONSTRAINT users_role_branch_check CHECK (
    (role IN ('BRANCH_ADMIN', 'TEACHER') AND branch_id IS NOT NULL)
    OR (role IN ('SYSTEM_ADMIN', 'TOP_MANAGER') AND branch_id IS NULL)
  );

-- 5. Guard teacher branch/role changes while active or future group assignments exist in another branch
CREATE OR REPLACE FUNCTION enforce_user_branch_integrity()
RETURNS trigger AS $$
BEGIN
  IF OLD.role = 'TEACHER' AND (
    NEW.role IS DISTINCT FROM OLD.role
    OR NEW.branch_id IS DISTINCT FROM OLD.branch_id
  ) THEN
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

DROP TRIGGER IF EXISTS users_enforce_branch_integrity ON users;
CREATE TRIGGER users_enforce_branch_integrity
  BEFORE UPDATE ON users
  FOR EACH ROW
  EXECUTE FUNCTION enforce_user_branch_integrity();

-- 6. Recompile enforce_gta_rules against new user_role and enforce same-branch teacher assignment
CREATE OR REPLACE FUNCTION enforce_gta_rules()
RETURNS trigger AS $$
DECLARE
  v_role user_role;
  v_teacher_branch_id UUID;
  v_group_branch_id UUID;
BEGIN
  IF TG_OP = 'INSERT' THEN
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
