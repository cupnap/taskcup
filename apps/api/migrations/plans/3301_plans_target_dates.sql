ALTER TABLE issues ADD COLUMN target_start date, ADD COLUMN target_end date,
  ADD CONSTRAINT issues_target_date_range CHECK (target_start <= target_end) NOT VALID;
