ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_branch_check;

ALTER TABLE users
  ADD CONSTRAINT users_role_branch_check CHECK (
    (role = 'BRANCH_ADMIN' AND branch_id IS NOT NULL)
    OR (role = 'TEACHER')
    OR (role IN ('SYSTEM_ADMIN', 'TOP_MANAGER', 'MANAGER') AND branch_id IS NULL)
  );
