ALTER TABLE goal_schedule_settings ADD COLUMN score_mode text NOT NULL DEFAULT 'simple'
  CHECK (score_mode IN ('simple','score'));
