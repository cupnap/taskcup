CREATE TABLE vcs_unmatched_ci (
  repository_id uuid NOT NULL,
  project_id uuid NOT NULL,
  provider text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('build','deployment')),
  pipeline_id text NOT NULL,
  external_id text NOT NULL,
  revision bigint NOT NULL,
  commit_sha text NOT NULL,
  record jsonb NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY(repository_id,project_id,provider,kind,pipeline_id,external_id),
  FOREIGN KEY(repository_id,project_id) REFERENCES vcs_repository_projects ON DELETE CASCADE
);

CREATE INDEX vcs_unmatched_ci_commit ON vcs_unmatched_ci(repository_id,commit_sha);
CREATE INDEX vcs_unmatched_ci_age ON vcs_unmatched_ci(repository_id,observed_at);
