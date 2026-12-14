CREATE TABLE site_export_maintenance (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT false,
  message text NOT NULL DEFAULT '' CHECK (length(message) <= 500),
  revision uuid NOT NULL DEFAULT gen_random_uuid()
);
INSERT INTO site_export_maintenance DEFAULT VALUES;

CREATE TABLE site_export_schedule (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT false,
  interval_hours int NOT NULL DEFAULT 24 CHECK (interval_hours BETWEEN 1 AND 720),
  retention_days int NOT NULL DEFAULT 30 CHECK (retention_days BETWEEN 1 AND 3650),
  format text NOT NULL DEFAULT 'native' CHECK (format IN ('native','xml')),
  next_run_at timestamptz,
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  CHECK (enabled = (next_run_at IS NOT NULL))
);
INSERT INTO site_export_schedule DEFAULT VALUES;

CREATE TABLE site_export_backups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  format text NOT NULL CHECK (format IN ('native','xml')),
  source text NOT NULL CHECK (source IN ('manual','scheduled')),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','ready','failed')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  started_at timestamptz,
  finished_at timestamptz,
  verified_at timestamptz,
  size_bytes bigint CHECK (size_bytes > 0),
  error_code text CHECK (error_code IN ('BACKUP_FAILED','VERIFICATION_FAILED','BACKUP_INTERRUPTED')),
  CHECK ((state IN ('ready','failed')) = (finished_at IS NOT NULL)),
  CHECK ((state = 'ready') = (size_bytes IS NOT NULL AND verified_at IS NOT NULL)),
  CHECK ((state = 'failed') = (error_code IS NOT NULL))
);
CREATE INDEX site_export_backups_history ON site_export_backups(created_at DESC,id DESC);
CREATE INDEX site_export_backups_pending ON site_export_backups(created_at,id) WHERE state IN ('queued','running');
CREATE INDEX site_export_backups_expiry ON site_export_backups(finished_at,id) WHERE state IN ('ready','failed');
