-- Phase 1 Remediation M2: Protect the last active SYSTEM_ADMIN account transactionally
-- Lock namespace 1004 (global admin lifecycle) is disjoint from 1003 -> 1001 -> 1002.

CREATE OR REPLACE FUNCTION enforce_last_system_admin_guard()
RETURNS trigger AS $$
BEGIN
  IF OLD.role = 'SYSTEM_ADMIN'
     AND OLD.is_active = true
     AND (NEW.role IS DISTINCT FROM 'SYSTEM_ADMIN' OR NEW.is_active = false) THEN
    PERFORM pg_advisory_xact_lock(1004, 1);

    IF NOT EXISTS (
      SELECT 1
      FROM users
      WHERE role = 'SYSTEM_ADMIN'
        AND is_active = true
        AND id <> OLD.id
    ) THEN
      RAISE EXCEPTION 'LAST_SYSTEM_ADMIN_PROTECTED: Cannot deactivate or demote the last active SYSTEM_ADMIN'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS users_protect_last_system_admin ON users;
CREATE TRIGGER users_protect_last_system_admin
  BEFORE UPDATE ON users
  FOR EACH ROW
  EXECUTE FUNCTION enforce_last_system_admin_guard();
