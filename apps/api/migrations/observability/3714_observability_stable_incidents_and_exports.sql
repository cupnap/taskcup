ALTER TABLE observability_alert_watermark ADD COLUMN signals jsonb NOT NULL DEFAULT '[]';
ALTER TABLE observability_replica_samples ADD COLUMN sampled_at timestamptz NOT NULL DEFAULT '-infinity';
ALTER TABLE observability_alerts ADD COLUMN severity_notified_at timestamptz;
CREATE INDEX observability_alert_database_history ON observability_alerts(opened_at DESC)
  WHERE check_name='database';

ALTER TABLE observability_export_issues ADD COLUMN csv_row text;

-- Completed exports from the old release had no stored values to serve.
UPDATE observability_exports SET state='failed',failure='processing'
  WHERE state='completed' AND row_count>0;

-- Resume incomplete exports by materializing their legacy keys from the beginning.
UPDATE observability_exports SET cursor=NULL,row_count=0,attempts=0,lease_until=NULL
  WHERE state='running' AND cursor IS NOT NULL;
