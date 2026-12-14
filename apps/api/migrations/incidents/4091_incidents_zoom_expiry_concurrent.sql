CREATE INDEX CONCURRENTLY IF NOT EXISTS incident_zoom_end_time ON incident_zoom_meetings
  (((coalesce(confirmed_at,starts_at) AT TIME ZONE 'UTC')+duration*interval '1 minute'),id)
  WHERE state IN ('scheduled','failed') AND remote_id IS NOT NULL AND NOT recording_pending;
