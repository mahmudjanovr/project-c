-- Coin Ledger Read & Keyset Pagination Indexes (Migration 0014)
-- Additive composite indexes supporting (created_at DESC, id DESC) keyset pagination
-- for student history and group ledger read queries.
-- Note: Standard CREATE INDEX IF NOT EXISTS is used because migrate.ts executes each
-- migration inside an explicit BEGIN/COMMIT transaction block (incompatible with CONCURRENTLY).

CREATE INDEX IF NOT EXISTS idx_coin_ledger_student_history
  ON coin_ledger_entries (student_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_coin_ledger_group_history
  ON coin_ledger_entries (group_id, created_at DESC, id DESC);
