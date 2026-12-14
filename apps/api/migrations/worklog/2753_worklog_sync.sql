-- taskcup:online
CREATE TABLE worklog_tombstones (
  rest_id bigint PRIMARY KEY,
  issue_id uuid NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  project_id uuid NOT NULL,
  restriction text,
  deleted_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX worklog_tombstones_sync_idx ON worklog_tombstones (deleted_at,rest_id);
CREATE INDEX worklog_tombstones_issue_idx ON worklog_tombstones (issue_id);
