ALTER TABLE vcs_connections DROP CONSTRAINT vcs_connections_provider_check;
ALTER TABLE vcs_connections ADD COLUMN jira_publisher_id uuid UNIQUE;
ALTER TABLE vcs_connections ADD CONSTRAINT vcs_connections_provider_check
  CHECK ((provider IN ('gitlab','bitbucket','github','gitea','bitbucket-dc') AND jira_publisher_id IS NULL)
    OR (provider='jira' AND jira_publisher_id IS NOT NULL)) NOT VALID;

ALTER TABLE vcs_repositories ADD COLUMN jira_revision bigint;
ALTER TABLE vcs_items ADD COLUMN jira_revision bigint;
