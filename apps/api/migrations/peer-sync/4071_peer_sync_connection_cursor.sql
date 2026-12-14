ALTER TABLE peer_sites
  ADD COLUMN sync_poll_at timestamptz DEFAULT (statement_timestamp()+interval '30 seconds'),
  ADD COLUMN sync_cursor jsonb;

ALTER TABLE peer_sync_bindings ADD COLUMN remote_observed_at timestamptz;
