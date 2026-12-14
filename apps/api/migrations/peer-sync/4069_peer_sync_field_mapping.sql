ALTER TABLE peer_sync_configurations ADD COLUMN field_mappings jsonb NOT NULL DEFAULT '[]';
