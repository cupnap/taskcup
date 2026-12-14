ALTER TABLE goal_schedule_settings DROP CONSTRAINT goal_schedule_settings_goal_reminder_day_check;
ALTER TABLE goal_schedule_settings ADD CHECK (goal_reminder_day BETWEEN 1 AND 31);
ALTER TABLE goal_schedule_settings DROP CONSTRAINT goal_schedule_settings_goal_digest_day_check;
ALTER TABLE goal_schedule_settings ADD CHECK (goal_digest_day BETWEEN 1 AND 31);
ALTER TABLE goal_schedule_windows ADD COLUMN time_zone text NOT NULL DEFAULT 'site';
ALTER TABLE goal_schedule_windows DROP CONSTRAINT goal_schedule_windows_pkey;
ALTER TABLE goal_schedule_windows ADD PRIMARY KEY(kind,period,time_zone);
