ALTER TABLE demo_visits ADD COLUMN last_active_at timestamptz NOT NULL DEFAULT statement_timestamp();
CREATE INDEX demo_visits_by_activity ON demo_visits(last_active_at,user_id);
