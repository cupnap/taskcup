ALTER TABLE peer_sync_legacy_pair_scope
  ALTER COLUMN remote_id DROP NOT NULL,
  ADD COLUMN remote_key text,
  ADD CHECK ((remote_id IS NULL) <> (remote_key IS NULL));

-- 4076 inferred the creation project's scope from the rule, which was
-- independent of existing manual bindings. Preserve only the individual pair.
WITH rollout AS (
  SELECT applied_at FROM taskcup_migrations WHERE name='4076_peer_sync_scope_and_recovery.sql'
), configured_since_rollout AS MATERIALIZED (
  SELECT DISTINCT a.object_id AS site_id FROM audit_entries a CROSS JOIN rollout
  WHERE a.action='peer-sync.manage' AND a.method='PUT' AND a.at>=rollout.applied_at
    AND a.route='/projects/:projectId/peer-sites/:peerSiteId/sync' AND a.object_id IS NOT NULL
), removed AS (
  DELETE FROM peer_sync_legacy_pair_scope scope USING peer_sync_bindings b,configured_since_rollout configured
  WHERE scope.binding_id=b.id AND b.site_id=configured.site_id
)
INSERT INTO peer_sync_legacy_pair_scope(binding_id,remote_id,remote_key)
SELECT b.id,b.remote_id::uuid,CASE WHEN b.remote_id IS NULL THEN b.remote_key END
FROM peer_sync_bindings b
JOIN peer_sync_configurations c ON c.site_id=b.site_id
JOIN peer_sites s ON s.id=b.site_id
CROSS JOIN rollout
WHERE s.provider='taskcup'
  AND NOT EXISTS (SELECT FROM configured_since_rollout configured WHERE configured.site_id=b.site_id)
  AND c.remote_projects=CASE WHEN c.creation->>'project' IS NULL THEN '[]'::jsonb
    ELSE jsonb_build_array(c.creation->>'project') END
  AND (
    (b.last_synced_at<=rollout.applied_at AND pg_input_is_valid(b.remote_id,'uuid'))
    OR (b.remote_id IS NULL AND b.remote_key IS NOT NULL AND b.last_synced_at IS NULL
      AND b.create_submitted_at IS NULL)
  )
ON CONFLICT(binding_id) DO NOTHING;

UPDATE peer_sync_bindings b
SET sync_ready_at=statement_timestamp(),sync_failures=0
FROM peer_sync_legacy_pair_scope scope
WHERE b.id=scope.binding_id AND b.state='remote-unavailable';
