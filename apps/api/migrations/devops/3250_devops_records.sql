CREATE TABLE devops_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  publisher_id uuid NOT NULL,
  repository_id uuid,
  provider text NOT NULL,
  pipeline_id text NOT NULL,
  external_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('build','deployment','flag','vulnerability')),
  revision bigint NOT NULL CHECK (revision >= 0),
  last_updated timestamptz,
  status text,
  signal_revision bigint,
  environment_type text,
  discoverable boolean NOT NULL DEFAULT false,
  item jsonb,
  FOREIGN KEY(repository_id,project_id) REFERENCES vcs_repository_projects ON DELETE CASCADE,
  UNIQUE(project_id,publisher_id,provider,pipeline_id,external_id,kind)
);

CREATE INDEX devops_records_project_order ON devops_records(project_id, last_updated DESC, id DESC)
  WHERE item IS NOT NULL;
CREATE INDEX devops_records_project_kind_order ON devops_records(project_id, kind, last_updated DESC, id DESC)
  WHERE item IS NOT NULL;

CREATE TABLE devops_issue_links (
  record_id uuid NOT NULL REFERENCES devops_records ON DELETE CASCADE,
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  triaged boolean NOT NULL DEFAULT false,
  PRIMARY KEY(record_id, issue_id)
);
CREATE INDEX devops_issue_links_issue ON devops_issue_links(issue_id, record_id);
CREATE UNIQUE INDEX devops_issue_links_triage ON devops_issue_links(record_id) WHERE triaged;
