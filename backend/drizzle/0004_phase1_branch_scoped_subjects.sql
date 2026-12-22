-- Phase 1B: Branch-Specific Subjects Ownership & Same-Branch Group Subject Integrity

ALTER TABLE subjects
  ADD COLUMN IF NOT EXISTS branch_id UUID NULL REFERENCES branches(id) ON DELETE RESTRICT;

ALTER TABLE subjects
  DROP CONSTRAINT IF EXISTS subjects_name_key;

-- Safely preserve any existing subject records by assigning or splitting per branch
DO $$
DECLARE
  v_subj RECORD;
  v_branch_ids UUID[];
  v_primary_branch UUID;
  v_other_branch UUID;
  v_new_subject_id UUID;
  v_total_branches INT;
  v_only_branch UUID;
BEGIN
  SELECT count(*) INTO v_total_branches FROM branches;
  IF v_total_branches = 1 THEN
    SELECT id INTO v_only_branch FROM branches LIMIT 1;
  END IF;

  FOR v_subj IN SELECT id, name, is_active, created_at, updated_at FROM subjects WHERE branch_id IS NULL LOOP
    SELECT array_agg(DISTINCT g.branch_id ORDER BY g.branch_id)
      INTO v_branch_ids
      FROM groups g
     WHERE g.subject_id = v_subj.id;

    IF v_branch_ids IS NULL OR array_length(v_branch_ids, 1) IS NULL THEN
      IF v_only_branch IS NOT NULL THEN
        UPDATE subjects SET branch_id = v_only_branch WHERE id = v_subj.id;
      ELSE
        RAISE EXCEPTION 'Subject % (%) has no groups and multiple/zero branches exist; assign branch_id before migrating.', v_subj.name, v_subj.id;
      END IF;
    ELSIF array_length(v_branch_ids, 1) = 1 THEN
      UPDATE subjects SET branch_id = v_branch_ids[1] WHERE id = v_subj.id;
    ELSE
      v_primary_branch := v_branch_ids[1];
      UPDATE subjects SET branch_id = v_primary_branch WHERE id = v_subj.id;

      -- Controlled transactional update: drop & immediately re-validate composite FK around split
      ALTER TABLE group_memberships DROP CONSTRAINT gm_group_same_branch_subject_fk;
      ALTER TABLE groups DISABLE TRIGGER groups_immutable_fields;
      ALTER TABLE group_memberships DISABLE TRIGGER gm_enforce_rules;

      FOREACH v_other_branch IN ARRAY v_branch_ids[2:array_length(v_branch_ids, 1)] LOOP
        INSERT INTO subjects (branch_id, name, is_active, created_at, updated_at)
        VALUES (v_other_branch, v_subj.name, v_subj.is_active, v_subj.created_at, v_subj.updated_at)
        RETURNING id INTO v_new_subject_id;

        UPDATE groups
           SET subject_id = v_new_subject_id
         WHERE branch_id = v_other_branch AND subject_id = v_subj.id;

        UPDATE group_memberships
           SET subject_id = v_new_subject_id
         WHERE branch_id = v_other_branch AND subject_id = v_subj.id;
      END LOOP;

      ALTER TABLE group_memberships ENABLE TRIGGER gm_enforce_rules;
      ALTER TABLE groups ENABLE TRIGGER groups_immutable_fields;
      ALTER TABLE group_memberships
        ADD CONSTRAINT gm_group_same_branch_subject_fk
        FOREIGN KEY (branch_id, subject_id, group_id)
        REFERENCES groups(branch_id, subject_id, id)
        ON DELETE RESTRICT;
    END IF;
  END LOOP;
END
$$;

ALTER TABLE subjects
  ALTER COLUMN branch_id SET NOT NULL;

ALTER TABLE subjects
  ADD CONSTRAINT subjects_branch_name_unique UNIQUE (branch_id, name);

ALTER TABLE subjects
  ADD CONSTRAINT subjects_branch_id_unique UNIQUE (branch_id, id);

CREATE INDEX IF NOT EXISTS idx_subjects_branch_id ON subjects(branch_id);

CREATE OR REPLACE FUNCTION prevent_subject_branch_change()
RETURNS trigger AS $$
BEGIN
  IF NEW.branch_id IS DISTINCT FROM OLD.branch_id THEN
    RAISE EXCEPTION 'subjects.branch_id is immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS subjects_immutable_branch ON subjects;
CREATE TRIGGER subjects_immutable_branch
  BEFORE UPDATE ON subjects
  FOR EACH ROW
  EXECUTE FUNCTION prevent_subject_branch_change();

DROP TRIGGER IF EXISTS subjects_no_delete ON subjects;
CREATE TRIGGER subjects_no_delete
  BEFORE DELETE ON subjects
  FOR EACH ROW
  EXECUTE FUNCTION prevent_row_delete();

-- Enforce at PostgreSQL level that a group can only reference a subject in the same branch
ALTER TABLE groups
  ADD CONSTRAINT groups_same_branch_subject_fk
  FOREIGN KEY (branch_id, subject_id)
  REFERENCES subjects(branch_id, id)
  ON DELETE RESTRICT;

-- Serialize concurrent membership inserts per student before GiST exclusion check to prevent 40P01 deadlocks
CREATE OR REPLACE FUNCTION enforce_gm_rules()
RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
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
