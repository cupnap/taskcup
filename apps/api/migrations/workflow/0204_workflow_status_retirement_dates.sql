ALTER TABLE workflow_retired_statuses
  ADD COLUMN retired_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  DROP CONSTRAINT workflow_retired_statuses_pkey,
  ADD PRIMARY KEY (project_id,id,retired_at);

CREATE OR REPLACE VIEW issue_status_history_names AS
  SELECT id, project_id, name, NULL::timestamptz AS retired_at FROM issue_statuses
  UNION ALL
  SELECT id, project_id, name, retired_at FROM workflow_retired_statuses;
