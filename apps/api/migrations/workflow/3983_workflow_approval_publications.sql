ALTER TABLE workflow_schemes ADD COLUMN approval_revisions jsonb NOT NULL DEFAULT '{}';
ALTER TABLE workflow_approval_rounds ADD COLUMN configuration_version integer NOT NULL DEFAULT 0;
ALTER TABLE workflow_approval_rounds ADD COLUMN manually_excluded_group_users uuid[] NOT NULL DEFAULT '{}';

CREATE TABLE workflow_approval_publications (
  id uuid PRIMARY KEY REFERENCES projects ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES users,
  event jsonb NOT NULL DEFAULT '{}',
  versions integer[] NOT NULL DEFAULT '{}',
  moves jsonb NOT NULL,
  step integer NOT NULL DEFAULT 0,
  cursor uuid,
  attempts integer NOT NULL DEFAULT 0,
  processed integer NOT NULL DEFAULT 0,
  error_code text,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','completed','failed')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ready_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX workflow_approval_publications_ready ON workflow_approval_publications(ready_at,created_at,id)
  WHERE state IN ('queued','running');

CREATE TABLE workflow_approval_publication_owners (
  actor_id uuid PRIMARY KEY REFERENCES projects ON DELETE CASCADE,
  last_dispatch bigint NOT NULL
);

CREATE TABLE workflow_approval_publication_placements (
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  issue_id uuid NOT NULL,
  status_id uuid NOT NULL,
  PRIMARY KEY (project_id,issue_id)
);
