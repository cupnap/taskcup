ALTER TABLE peer_sync_bindings ADD COLUMN item_cursors jsonb NOT NULL DEFAULT '{}';
ALTER TABLE peer_sync_configurations ADD COLUMN authorization_notified boolean NOT NULL DEFAULT false;
