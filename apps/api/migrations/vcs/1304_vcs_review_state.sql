ALTER TABLE vcs_connections ADD COLUMN public_url text, ADD COLUMN detected_public_url text;
ALTER TABLE vcs_repositories ALTER COLUMN url DROP NOT NULL, ADD COLUMN requests_synced_at timestamptz;
ALTER TABLE vcs_items ALTER COLUMN url DROP NOT NULL;
ALTER TABLE vcs_jobs ADD COLUMN full_sync boolean NOT NULL DEFAULT false;
ALTER TABLE vcs_smart_work ADD COLUMN connection_id uuid REFERENCES vcs_connections ON DELETE CASCADE;
UPDATE vcs_smart_work w SET connection_id=d.connection_id FROM vcs_deliveries d WHERE d.id=w.delivery_id;
ALTER TABLE vcs_smart_work ALTER COLUMN connection_id SET NOT NULL;
CREATE INDEX vcs_smart_work_connection ON vcs_smart_work(connection_id,available_at);
