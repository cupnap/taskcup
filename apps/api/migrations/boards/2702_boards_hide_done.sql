ALTER TABLE boards ADD COLUMN hide_done_after_days integer
  CHECK (hide_done_after_days BETWEEN 1 AND 3650);
