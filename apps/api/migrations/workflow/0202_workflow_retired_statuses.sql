CREATE TABLE workflow_retired_statuses (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  name text NOT NULL
);

CREATE VIEW issue_status_history_names AS
  SELECT id, project_id, name FROM issue_statuses
  UNION ALL
  SELECT id, project_id, name FROM workflow_retired_statuses;
