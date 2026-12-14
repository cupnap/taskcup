ALTER TABLE vcs_connections
  ADD COLUMN ci_history_days integer NOT NULL DEFAULT 0 CHECK (ci_history_days BETWEEN 0 AND 365);

ALTER TABLE vcs_repositories
  ADD COLUMN ci_synced_at timestamptz,
  ADD COLUMN ci_mapping_version integer NOT NULL DEFAULT 0;
