-- Use the delivered boundary even when an administrator changes the next schedule.
ALTER TABLE goal_schedule_windows ADD COLUMN cutoff_at timestamptz;
