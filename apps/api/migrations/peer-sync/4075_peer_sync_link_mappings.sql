ALTER TABLE peer_sync_configurations ADD COLUMN link_mappings jsonb NOT NULL DEFAULT '[]';
ALTER TABLE peer_sync_items DROP CONSTRAINT peer_sync_items_kind_check,
  ADD CONSTRAINT peer_sync_items_kind_check CHECK (kind IN ('comment','attachment','worklog','link'));
