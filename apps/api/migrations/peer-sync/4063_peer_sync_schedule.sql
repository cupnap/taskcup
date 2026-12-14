ALTER TABLE peer_sites
  ADD COLUMN sync_dispatched_at timestamptz NOT NULL DEFAULT '-infinity',
  ADD COLUMN sync_backoff_until timestamptz,
  ADD COLUMN sync_lease_id uuid,
  ADD COLUMN sync_lease_until timestamptz,
  ADD COLUMN sync_failures integer NOT NULL DEFAULT 0;

ALTER TABLE peer_sync_bindings
  ADD COLUMN sync_ready_at timestamptz,
  ADD COLUMN sync_revision bigint NOT NULL DEFAULT 0;

UPDATE peer_sync_bindings b SET sync_ready_at=j.ready_at
FROM (
  SELECT subject_id,min(ready_at) AS ready_at FROM ecosystem_jobs
  WHERE kind='peer-sync.reconcile' AND finished_at IS NULL GROUP BY subject_id
) j
WHERE b.id=j.subject_id AND b.state IN ('pending','synced','failed');

UPDATE peer_sync_bindings SET sync_ready_at=statement_timestamp()
WHERE sync_ready_at IS NULL AND state IN ('pending','synced');

UPDATE ecosystem_jobs SET finished_at=statement_timestamp(),outcome='discarded',lease_id=NULL,lease_until=NULL
WHERE kind='peer-sync.reconcile' AND finished_at IS NULL;
