CREATE TABLE directory_sync_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL REFERENCES directory_sync_sources ON DELETE CASCADE,
  source_revision int NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','blocked','failed','cancelled')),
  requested_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  started_at timestamptz,
  finished_at timestamptz,
  attempt int NOT NULL DEFAULT 0,
  ready_at timestamptz,
  lease uuid,
  lease_until timestamptz,
  created int NOT NULL DEFAULT 0,
  updated int NOT NULL DEFAULT 0,
  deactivated int NOT NULL DEFAULT 0,
  reason text
);
CREATE UNIQUE INDEX directory_sync_one_run ON directory_sync_runs(source_id) WHERE status IN ('queued','running');
CREATE INDEX directory_sync_run_history ON directory_sync_runs(source_id,requested_at DESC,id DESC);
CREATE INDEX directory_sync_runs_ready ON directory_sync_runs(ready_at,id) WHERE status IN ('queued','running');

ALTER TABLE directory_sync_runs ADD COLUMN kind text NOT NULL DEFAULT 'sync' CHECK (kind IN ('sync','ldap-write')),
  ADD COLUMN ldap_change jsonb;
