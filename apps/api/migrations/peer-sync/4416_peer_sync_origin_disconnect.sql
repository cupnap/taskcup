ALTER TABLE peer_project_passes ALTER COLUMN source_site_id DROP NOT NULL,
  DROP CONSTRAINT peer_project_passes_source_site_id_fkey,
  ADD FOREIGN KEY (source_site_id) REFERENCES peer_sync_configurations(site_id) ON DELETE SET NULL;

CREATE FUNCTION peer_project_detach_origin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.direction := 'inbound';
  NEW.state := 'disconnected';
  NEW.lease := NULL;
  NEW.lease_until := NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER peer_project_detach_origin BEFORE UPDATE OF source_site_id ON peer_project_passes
  FOR EACH ROW WHEN (NEW.source_site_id IS NULL) EXECUTE FUNCTION peer_project_detach_origin();
