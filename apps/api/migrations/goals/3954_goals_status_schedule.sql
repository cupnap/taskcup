CREATE TABLE goal_schedule_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT true,
  project_reminder_day smallint NOT NULL DEFAULT 5 CHECK (project_reminder_day BETWEEN 1 AND 7),
  project_digest_day smallint NOT NULL DEFAULT 1 CHECK (project_digest_day BETWEEN 1 AND 7),
  goal_reminder_day smallint NOT NULL DEFAULT 1 CHECK (goal_reminder_day BETWEEN 1 AND 28),
  goal_digest_day smallint NOT NULL DEFAULT 8 CHECK (goal_digest_day BETWEEN 1 AND 28),
  hour smallint NOT NULL DEFAULT 9 CHECK (hour BETWEEN 0 AND 23),
  version integer NOT NULL DEFAULT 1
);
INSERT INTO goal_schedule_settings DEFAULT VALUES;

CREATE TABLE goal_schedule_windows (
  kind text NOT NULL,
  period date NOT NULL,
  PRIMARY KEY(kind,period)
);

CREATE TABLE goal_schedule_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source text NOT NULL CHECK (source IN ('taskcup','home')),
  project_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  event jsonb NOT NULL DEFAULT '{}',
  moves jsonb NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','completed','failed')),
  step integer NOT NULL DEFAULT 0,
  cursor uuid,
  processed integer NOT NULL DEFAULT 0,
  attempts integer NOT NULL DEFAULT 0,
  error_code text,
  ready_at timestamptz NOT NULL DEFAULT now(),
  last_batch_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX goal_schedule_one_active_project ON goal_schedule_jobs(source,project_id) WHERE state IN ('queued','running');
CREATE INDEX goal_schedule_ready ON goal_schedule_jobs(last_batch_at NULLS FIRST,created_at,id) WHERE state IN ('queued','running');

CREATE TABLE goal_schedule_notices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source text NOT NULL CHECK (source IN ('taskcup','home')),
  project_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  kind text NOT NULL,
  period date NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  UNIQUE(source,project_id,user_id,kind,period)
);
CREATE INDEX goal_schedule_notices_user ON goal_schedule_notices(user_id);
CREATE INDEX goal_schedule_notices_retention ON goal_schedule_notices(period,id);
