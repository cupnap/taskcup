CREATE TABLE vcs_smart_work (
  delivery_id uuid PRIMARY KEY REFERENCES vcs_deliveries ON DELETE CASCADE,
  repository_id uuid NOT NULL REFERENCES vcs_repositories ON DELETE CASCADE,
  credential_version integer NOT NULL,
  payload jsonb NOT NULL,
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease uuid,
  attempts integer NOT NULL DEFAULT 0
);
CREATE INDEX vcs_smart_work_ready ON vcs_smart_work(available_at,delivery_id);

CREATE TABLE vcs_smart_actions (
  repository_id uuid NOT NULL REFERENCES vcs_repositories ON DELETE CASCADE,
  sha text NOT NULL,
  command_index integer NOT NULL,
  PRIMARY KEY(repository_id,sha,command_index)
);

ALTER TABLE vcs_deliveries ADD COLUMN attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN credential_version integer NOT NULL DEFAULT 1;

CREATE TABLE vcs_provider_backoff (
  connection_id uuid PRIMARY KEY REFERENCES vcs_connections ON DELETE CASCADE,
  until_at timestamptz NOT NULL
);
