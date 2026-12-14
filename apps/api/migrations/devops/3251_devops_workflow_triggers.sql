CREATE TABLE devops_workflow_rules (
  project_id uuid PRIMARY KEY REFERENCES projects ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES users ON DELETE RESTRICT,
  version integer NOT NULL CHECK (version > 0),
  rules jsonb NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE devops_workflow_receipts (
  event_id uuid NOT NULL REFERENCES outbox_events(id) ON DELETE CASCADE,
  issue_id uuid NOT NULL,
  PRIMARY KEY(event_id,issue_id)
);
