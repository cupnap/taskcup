CREATE TABLE worklog_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT true,
  hours_per_day numeric NOT NULL DEFAULT 8 CHECK (hours_per_day BETWEEN 0.01 AND 24),
  days_per_week numeric NOT NULL DEFAULT 5 CHECK (days_per_week BETWEEN 0.01 AND 7),
  format text NOT NULL DEFAULT 'pretty' CHECK (format IN ('pretty', 'days', 'hours')),
  default_unit text NOT NULL DEFAULT 'minute' CHECK (default_unit IN ('minute', 'hour', 'day', 'week'))
);
INSERT INTO worklog_settings DEFAULT VALUES;

CREATE TABLE worklog_estimates (
  issue_id uuid PRIMARY KEY REFERENCES issues ON DELETE CASCADE,
  original_seconds integer CHECK (original_seconds>=0),
  remaining_seconds integer CHECK (remaining_seconds>=0),
  CHECK (original_seconds IS NOT NULL OR remaining_seconds IS NOT NULL)
);

CREATE TABLE worklog_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  author_id uuid NOT NULL REFERENCES users,
  seconds integer NOT NULL CHECK (seconds>0),
  started_at timestamptz NOT NULL,
  comment text NOT NULL DEFAULT '' CHECK (length(comment)<=20000),
  restriction text CHECK (restriction ~ '^(role|group):[^:]+$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX worklog_entries_issue ON worklog_entries(issue_id,started_at DESC,id DESC);
CREATE INDEX worklog_entries_author ON worklog_entries(author_id,started_at,issue_id);
CREATE INDEX worklog_entries_started ON worklog_entries(started_at,issue_id);
