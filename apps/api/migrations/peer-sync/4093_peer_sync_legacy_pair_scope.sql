CREATE TABLE peer_sync_legacy_pair_scope (
  binding_id uuid PRIMARY KEY REFERENCES peer_sync_bindings(id) ON DELETE CASCADE,
  remote_id uuid NOT NULL
);

INSERT INTO peer_sync_legacy_pair_scope(binding_id,remote_id)
SELECT b.id,b.remote_id::uuid
FROM peer_sync_bindings b
JOIN peer_sync_configurations c ON c.site_id=b.site_id
JOIN peer_sites s ON s.id=b.site_id
JOIN taskcup_migrations m ON m.name='4076_peer_sync_scope_and_recovery.sql'
WHERE s.provider='taskcup' AND c.remote_projects='[]'::jsonb
  AND (c.creation IS NULL OR c.creation='null'::jsonb)
  AND b.last_synced_at<=m.applied_at AND pg_input_is_valid(b.remote_id,'uuid');
