CREATE TABLE site_export_restore_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  backup_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  session_id uuid,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','completed','failed')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  error_code text CHECK (error_code IN ('SITE_RESTORE_FAILED','SITE_RESTORE_INTERRUPTED','SITE_RESTORE_AUTH')),
  CHECK ((session_id IS NOT NULL) = (state IN ('queued','running'))),
  CHECK ((finished_at IS NOT NULL) = (state IN ('completed','failed'))),
  CHECK ((error_code IS NOT NULL) = (state='failed'))
);
CREATE UNIQUE INDEX site_export_one_active_restore ON site_export_restore_jobs ((true)) WHERE state IN ('queued','running');
CREATE INDEX site_export_restore_expiry ON site_export_restore_jobs(finished_at,id) WHERE finished_at IS NOT NULL;
ALTER TABLE site_export_backups ADD COLUMN encrypted boolean NOT NULL DEFAULT false;
