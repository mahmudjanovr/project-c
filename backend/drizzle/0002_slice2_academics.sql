CREATE EXTENSION IF NOT EXISTS btree_gist;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'schedule_days') THEN
    CREATE TYPE schedule_days AS ENUM ('ODD', 'EVEN');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'lesson_status') THEN
    CREATE TYPE lesson_status AS ENUM ('SCHEDULED', 'COMPLETED', 'CANCELLED', 'RESCHEDULED');
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS subjects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL UNIQUE,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT subjects_name_length_check CHECK (char_length(btrim(name)) BETWEEN 2 AND 120)
);

CREATE TABLE IF NOT EXISTS groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  subject_id UUID NOT NULL REFERENCES subjects(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  schedule_days schedule_days NOT NULL,
  start_time TIME NOT NULL,
  end_time TIME NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT groups_name_length_check CHECK (char_length(btrim(name)) BETWEEN 2 AND 120),
  CONSTRAINT groups_time_order_check CHECK (start_time < end_time),
  CONSTRAINT groups_branch_id_unique UNIQUE (branch_id, id),
  CONSTRAINT groups_branch_subject_id_unique UNIQUE (branch_id, subject_id, id)
);

CREATE INDEX IF NOT EXISTS idx_groups_branch_id ON groups(branch_id);
CREATE INDEX IF NOT EXISTS idx_groups_subject_id ON groups(subject_id);

CREATE OR REPLACE FUNCTION prevent_group_immutable_fields()
RETURNS trigger AS $$
BEGIN
  IF NEW.branch_id IS DISTINCT FROM OLD.branch_id THEN
    RAISE EXCEPTION 'groups.branch_id is immutable' USING ERRCODE = '55000';
  END IF;
  IF NEW.subject_id IS DISTINCT FROM OLD.subject_id THEN
    RAISE EXCEPTION 'groups.subject_id is immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS groups_immutable_fields ON groups;
CREATE TRIGGER groups_immutable_fields
  BEFORE UPDATE ON groups
  FOR EACH ROW
  EXECUTE FUNCTION prevent_group_immutable_fields();

CREATE TABLE IF NOT EXISTS students (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  full_name TEXT NOT NULL,
  phone TEXT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT students_full_name_length_check CHECK (char_length(btrim(full_name)) BETWEEN 2 AND 150),
  CONSTRAINT students_branch_id_unique UNIQUE (branch_id, id)
);

CREATE INDEX IF NOT EXISTS idx_students_branch_id ON students(branch_id);

CREATE OR REPLACE FUNCTION prevent_row_delete()
RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'DELETE is prohibited on %', TG_TABLE_NAME USING ERRCODE = '55000';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS groups_no_delete ON groups;
CREATE TRIGGER groups_no_delete
  BEFORE DELETE ON groups
  FOR EACH ROW
  EXECUTE FUNCTION prevent_row_delete();

DROP TRIGGER IF EXISTS students_no_delete ON students;
CREATE TRIGGER students_no_delete
  BEFORE DELETE ON students
  FOR EACH ROW
  EXECUTE FUNCTION prevent_row_delete();

-- Helper: start of today in Asia/Tashkent as TIMESTAMPTZ
CREATE OR REPLACE FUNCTION tashkent_today_start()
RETURNS TIMESTAMPTZ AS $$
BEGIN
  RETURN (date_trunc('day', now() AT TIME ZONE 'Asia/Tashkent') AT TIME ZONE 'Asia/Tashkent');
END;
$$ LANGUAGE plpgsql STABLE;

CREATE TABLE IF NOT EXISTS group_teacher_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id UUID NOT NULL REFERENCES groups(id) ON DELETE RESTRICT,
  teacher_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  effective_from TIMESTAMPTZ NOT NULL,
  effective_to TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT gta_interval_check CHECK (effective_to IS NULL OR effective_from < effective_to),
  CONSTRAINT gta_one_active_teacher_per_group EXCLUDE USING gist (
    group_id WITH =,
    tstzrange(effective_from, COALESCE(effective_to, 'infinity'::timestamptz), '[)') WITH &&
  )
);

CREATE INDEX IF NOT EXISTS idx_gta_group_id ON group_teacher_assignments(group_id);
CREATE INDEX IF NOT EXISTS idx_gta_teacher_id ON group_teacher_assignments(teacher_id);

CREATE OR REPLACE FUNCTION enforce_gta_rules()
RETURNS trigger AS $$
DECLARE
  v_role user_role;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT role INTO v_role FROM users WHERE id = NEW.teacher_id;
    IF v_role IS DISTINCT FROM 'TEACHER' THEN
      RAISE EXCEPTION 'Assigned user must have role TEACHER' USING ERRCODE = '23514';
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

DROP TRIGGER IF EXISTS gta_enforce_rules ON group_teacher_assignments;
CREATE TRIGGER gta_enforce_rules
  BEFORE INSERT OR UPDATE ON group_teacher_assignments
  FOR EACH ROW
  EXECUTE FUNCTION enforce_gta_rules();

DROP TRIGGER IF EXISTS gta_no_delete ON group_teacher_assignments;
CREATE TRIGGER gta_no_delete
  BEFORE DELETE ON group_teacher_assignments
  FOR EACH ROW
  EXECUTE FUNCTION prevent_row_delete();

CREATE TABLE IF NOT EXISTS group_memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id UUID NOT NULL,
  student_id UUID NOT NULL,
  group_id UUID NOT NULL,
  subject_id UUID NOT NULL,
  effective_from TIMESTAMPTZ NOT NULL,
  effective_to TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT gm_student_same_branch_fk FOREIGN KEY (branch_id, student_id)
    REFERENCES students(branch_id, id) ON DELETE RESTRICT,
  CONSTRAINT gm_group_same_branch_subject_fk FOREIGN KEY (branch_id, subject_id, group_id)
    REFERENCES groups(branch_id, subject_id, id) ON DELETE RESTRICT,
  CONSTRAINT gm_interval_check CHECK (effective_to IS NULL OR effective_from < effective_to),
  CONSTRAINT gm_one_group_per_subject_per_student EXCLUDE USING gist (
    student_id WITH =,
    subject_id WITH =,
    tstzrange(effective_from, COALESCE(effective_to, 'infinity'::timestamptz), '[)') WITH &&
  )
);

CREATE INDEX IF NOT EXISTS idx_gm_group_id ON group_memberships(group_id);
CREATE INDEX IF NOT EXISTS idx_gm_student_id ON group_memberships(student_id);
CREATE INDEX IF NOT EXISTS idx_gm_branch_id ON group_memberships(branch_id);

CREATE OR REPLACE FUNCTION enforce_gm_rules()
RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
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

DROP TRIGGER IF EXISTS gm_enforce_rules ON group_memberships;
CREATE TRIGGER gm_enforce_rules
  BEFORE INSERT OR UPDATE ON group_memberships
  FOR EACH ROW
  EXECUTE FUNCTION enforce_gm_rules();

DROP TRIGGER IF EXISTS gm_no_delete ON group_memberships;
CREATE TRIGGER gm_no_delete
  BEFORE DELETE ON group_memberships
  FOR EACH ROW
  EXECUTE FUNCTION prevent_row_delete();

CREATE TABLE IF NOT EXISTS lessons (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id UUID NOT NULL REFERENCES groups(id) ON DELETE RESTRICT,
  lesson_date DATE NOT NULL,
  scheduled_start_at TIMESTAMPTZ NOT NULL,
  scheduled_end_at TIMESTAMPTZ NOT NULL,
  status lesson_status NOT NULL DEFAULT 'SCHEDULED',
  rescheduled_from_lesson_id UUID NULL REFERENCES lessons(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT lessons_time_order_check CHECK (scheduled_start_at < scheduled_end_at),
  CONSTRAINT lessons_same_tashkent_date_check CHECK (
    (scheduled_start_at AT TIME ZONE 'Asia/Tashkent')::date = lesson_date
    AND (scheduled_end_at AT TIME ZONE 'Asia/Tashkent')::date = lesson_date
  ),
  CONSTRAINT lessons_no_group_overlap EXCLUDE USING gist (
    group_id WITH =,
    tstzrange(scheduled_start_at, scheduled_end_at, '[)') WITH &&
  ) WHERE (status NOT IN ('CANCELLED', 'RESCHEDULED'))
);

CREATE INDEX IF NOT EXISTS idx_lessons_group_date ON lessons(group_id, lesson_date);
CREATE INDEX IF NOT EXISTS idx_lessons_time_range ON lessons USING gist (
  tstzrange(scheduled_start_at, scheduled_end_at, '[)')
);

CREATE OR REPLACE FUNCTION enforce_lesson_rules()
RETURNS trigger AS $$
DECLARE
  v_lock_deadline TIMESTAMPTZ;
BEGIN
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
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS lessons_enforce_rules ON lessons;
CREATE TRIGGER lessons_enforce_rules
  BEFORE UPDATE ON lessons
  FOR EACH ROW
  EXECUTE FUNCTION enforce_lesson_rules();

DROP TRIGGER IF EXISTS lessons_no_delete ON lessons;
CREATE TRIGGER lessons_no_delete
  BEFORE DELETE ON lessons
  FOR EACH ROW
  EXECUTE FUNCTION prevent_row_delete();

-- Concurrent DB-level overlap enforcement with deterministic advisory locks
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

DROP TRIGGER IF EXISTS lessons_check_overlaps ON lessons;
CREATE TRIGGER lessons_check_overlaps
  AFTER INSERT OR UPDATE ON lessons
  FOR EACH ROW
  EXECUTE FUNCTION check_lesson_overlaps();

CREATE OR REPLACE FUNCTION check_gta_lesson_overlaps()
RETURNS trigger AS $$
DECLARE
  v_assign_range TSTZRANGE;
BEGIN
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

DROP TRIGGER IF EXISTS gta_check_lesson_overlaps ON group_teacher_assignments;
CREATE TRIGGER gta_check_lesson_overlaps
  AFTER INSERT OR UPDATE ON group_teacher_assignments
  FOR EACH ROW
  EXECUTE FUNCTION check_gta_lesson_overlaps();

CREATE OR REPLACE FUNCTION check_gm_lesson_overlaps()
RETURNS trigger AS $$
DECLARE
  v_mem_range TSTZRANGE;
BEGIN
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

DROP TRIGGER IF EXISTS gm_check_lesson_overlaps ON group_memberships;
CREATE TRIGGER gm_check_lesson_overlaps
  AFTER INSERT OR UPDATE ON group_memberships
  FOR EACH ROW
  EXECUTE FUNCTION check_gm_lesson_overlaps();
