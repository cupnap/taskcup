-- The old sender could acknowledge a delayed response after a newer local edit.
-- Existing pairs retain their last legacy checkpoint until the first field sync.
-- PostgreSQL's fast default marks existing rows without rewriting the table.
ALTER TABLE peer_sync_bindings ADD COLUMN legacy_field_baseline jsonb DEFAULT '{}'::jsonb;
ALTER TABLE peer_sync_bindings ALTER COLUMN legacy_field_baseline DROP DEFAULT;

ALTER TABLE peer_sync_bindings DROP CONSTRAINT peer_sync_bindings_state_check;
ALTER TABLE peer_sync_bindings ADD CONSTRAINT peer_sync_bindings_state_check
  CHECK (state IN ('pending','synced','remote-unavailable','authorization-required','local-unavailable','failed','field-conflict')) NOT VALID;
