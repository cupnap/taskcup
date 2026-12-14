-- Meetings stay with the Zoom account of the project that scheduled them and follow their issue on a move.
DELETE FROM incident_zoom_issue_schedule s USING incident_zoom_issue_schedule other
WHERE s.issue_id=other.issue_id AND (other.starts_at,other.project_id)<(s.starts_at,s.project_id);
ALTER TABLE incident_zoom_issue_schedule DROP CONSTRAINT incident_zoom_issue_schedule_pkey;
ALTER TABLE incident_zoom_issue_schedule DROP COLUMN project_id;
ALTER TABLE incident_zoom_issue_schedule ADD PRIMARY KEY (issue_id);

INSERT INTO incident_zoom_issue_schedule(issue_id,starts_at)
SELECT m.issue_id,min(coalesce(m.confirmed_at,m.starts_at)) FROM incident_zoom_meetings m
WHERE m.state='scheduled' OR (m.state IN ('failed','cancelling','rescheduling') AND m.remote_id IS NOT NULL)
GROUP BY m.issue_id
ON CONFLICT(issue_id) DO UPDATE SET starts_at=excluded.starts_at;

CREATE OR REPLACE FUNCTION incident_zoom_update_schedule() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  old_time timestamptz;
  new_time timestamptz;
  old_selected timestamptz;
BEGIN
  IF TG_OP='UPDATE' OR TG_OP='DELETE' THEN
    IF OLD.state='scheduled' OR (OLD.state IN ('failed','cancelling','rescheduling') AND OLD.remote_id IS NOT NULL) THEN
      old_time := coalesce(OLD.confirmed_at,OLD.starts_at);
    END IF;
  END IF;
  IF TG_OP='UPDATE' OR TG_OP='INSERT' THEN
    IF NEW.state='scheduled' OR (NEW.state IN ('failed','cancelling','rescheduling') AND NEW.remote_id IS NOT NULL) THEN
      new_time := coalesce(NEW.confirmed_at,NEW.starts_at);
    END IF;
  END IF;
  IF old_time IS NOT DISTINCT FROM new_time THEN RETURN NULL; END IF;
  IF new_time IS NOT NULL AND (old_time IS NULL OR new_time<old_time) THEN
    INSERT INTO incident_zoom_issue_schedule(issue_id,starts_at) VALUES(NEW.issue_id,new_time)
    ON CONFLICT(issue_id) DO UPDATE SET starts_at=least(incident_zoom_issue_schedule.starts_at,excluded.starts_at);
    RETURN NULL;
  END IF;
  SELECT starts_at INTO old_selected FROM incident_zoom_issue_schedule WHERE issue_id=OLD.issue_id FOR UPDATE;
  IF old_selected IS DISTINCT FROM old_time THEN RETURN NULL; END IF;
  UPDATE incident_zoom_issue_schedule SET starts_at=next.starts_at FROM (
    SELECT coalesce(confirmed_at,starts_at) AS starts_at FROM incident_zoom_meetings
    WHERE issue_id=OLD.issue_id
      AND (state='scheduled' OR (state IN ('failed','cancelling','rescheduling') AND remote_id IS NOT NULL))
    ORDER BY coalesce(confirmed_at,starts_at) LIMIT 1
  ) next WHERE issue_id=OLD.issue_id;
  IF NOT FOUND THEN DELETE FROM incident_zoom_issue_schedule WHERE issue_id=OLD.issue_id; END IF;
  RETURN NULL;
END
$$;
