-- A record read again for its placement waits longer each round and is reported after a few, so it cannot hold the pass.
ALTER TABLE peer_project_issue_retries ADD COLUMN attempts smallint NOT NULL DEFAULT 0,
  ADD COLUMN ready_at timestamptz NOT NULL DEFAULT '-infinity';
