CREATE SEQUENCE devops_workflow_dispatch_order;

CREATE TABLE devops_workflow_owners (
  actor_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  last_dispatch bigint NOT NULL DEFAULT 0
);

CREATE TABLE devops_workflow_jobs (
  id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  actor_id uuid GENERATED ALWAYS AS (id) STORED,
  state text NOT NULL DEFAULT 'completed' CHECK (state IN ('queued','running','completed')),
  attempts integer NOT NULL DEFAULT 0,
  ready_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX devops_workflow_jobs_ready ON devops_workflow_jobs (ready_at,actor_id)
  WHERE state IN ('queued','running');

-- A project holds one dispatch slot. Signals survive outbox retention once admitted.
CREATE TABLE devops_workflow_pending (
  ordinal bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES devops_workflow_jobs(id) ON DELETE CASCADE,
  event_id uuid NOT NULL,
  issue_id uuid NOT NULL,
  signal jsonb NOT NULL,
  UNIQUE (event_id,issue_id)
);
CREATE INDEX devops_workflow_pending_head ON devops_workflow_pending (project_id,ordinal);

ALTER TABLE devops_workflow_receipts ADD COLUMN error_code text;
