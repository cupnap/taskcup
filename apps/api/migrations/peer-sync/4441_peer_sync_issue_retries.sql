CREATE TABLE peer_project_issue_retries (
  site_id uuid NOT NULL REFERENCES peer_project_passes ON DELETE CASCADE,
  remote_id text NOT NULL,
  remote_key text NOT NULL,
  ready boolean NOT NULL DEFAULT true,
  PRIMARY KEY (site_id,remote_id)
);
CREATE INDEX peer_project_issue_retries_ready ON peer_project_issue_retries(site_id,remote_id) WHERE ready;
CREATE INDEX peer_project_issue_retries_key ON peer_project_issue_retries(site_id,remote_key) WHERE NOT ready;

-- A previous transfer may have reported a collision and then lost the deferred ID.
INSERT INTO peer_project_issue_retries(site_id,remote_id,remote_key)
SELECT r.site_id,r.remote_id,r.remote_issue_key FROM peer_project_reports r
WHERE r.reason='key-conflict' AND r.remote_issue_key IS NOT NULL AND NOT EXISTS (
  SELECT FROM peer_sync_bindings b WHERE b.site_id=r.site_id AND b.remote_id=r.remote_id
);
