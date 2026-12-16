ALTER TABLE peer_project_detail_pages ADD COLUMN reading_id uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN withdrawing boolean NOT NULL DEFAULT false;
ALTER TABLE peer_sync_items ADD COLUMN project_reading_id uuid;
