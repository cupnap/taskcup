ALTER TABLE vcs_connections DROP CONSTRAINT vcs_connections_provider_check;
ALTER TABLE vcs_connections ADD CHECK (provider IN ('gitlab','bitbucket','github','gitea','bitbucket-dc'));
