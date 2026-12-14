ALTER TABLE peer_sync_configurations ADD COLUMN remote_projects jsonb NOT NULL DEFAULT '[]'
  CHECK (jsonb_typeof(remote_projects)='array');

UPDATE peer_sync_configurations c SET remote_projects=scope.projects
FROM (
  SELECT c.site_id,jsonb_agg(DISTINCT project) AS projects FROM peer_sync_configurations c
  JOIN peer_sites s ON s.id=c.site_id
  CROSS JOIN LATERAL (
    SELECT c.creation->>'project' AS project WHERE c.creation IS NOT NULL AND c.creation<>'null'::jsonb
    UNION SELECT regexp_replace(b.remote_key,'-[0-9]+$','') FROM peer_sync_bindings b
      WHERE b.site_id=c.site_id AND s.provider<>'taskcup' AND b.remote_key IS NOT NULL
  ) known
  WHERE project IS NOT NULL
  GROUP BY c.site_id
) scope
WHERE c.site_id=scope.site_id;

ALTER TABLE peer_sync_bindings ADD COLUMN sync_failures smallint NOT NULL DEFAULT 0;

UPDATE peer_sync_bindings SET sync_ready_at=statement_timestamp() WHERE sync_ready_at IS NULL;

CREATE TABLE peer_sync_unlinked (
  site_id uuid NOT NULL REFERENCES peer_sync_configurations(site_id) ON DELETE CASCADE,
  issue_id uuid NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  PRIMARY KEY (site_id,issue_id)
);
CREATE INDEX peer_sync_unlinked_issue ON peer_sync_unlinked(issue_id);
