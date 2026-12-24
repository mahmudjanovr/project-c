-- Phase 1 Hardening: Revoke default PUBLIC EXECUTE privilege on lock_group_lesson_batch
-- and explicitly grant EXECUTE only to the runtime application role (educore_app).

REVOKE EXECUTE ON FUNCTION public.lock_group_lesson_batch(UUID, TIMESTAMPTZ, TIMESTAMPTZ)
  FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'educore_app') THEN
    GRANT EXECUTE ON FUNCTION public.lock_group_lesson_batch(UUID, TIMESTAMPTZ, TIMESTAMPTZ)
      TO educore_app;
  END IF;
END
$$;
