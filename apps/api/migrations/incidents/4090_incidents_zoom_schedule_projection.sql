CREATE TABLE incident_zoom_issue_schedule (
  issue_id uuid NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  project_id uuid NOT NULL,
  starts_at timestamptz NOT NULL,
  PRIMARY KEY (issue_id,project_id)
);

INSERT INTO incident_zoom_issue_schedule(issue_id,project_id,starts_at)
SELECT m.issue_id,m.project_id,min(coalesce(m.confirmed_at,m.starts_at))
FROM incident_zoom_meetings m JOIN issues i ON i.id=m.issue_id AND i.project_id=m.project_id
WHERE m.state='scheduled' OR (m.state IN ('failed','cancelling','rescheduling') AND m.remote_id IS NOT NULL)
GROUP BY m.issue_id,m.project_id;

CREATE FUNCTION incident_zoom_update_schedule() RETURNS trigger LANGUAGE plpgsql AS $$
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
    INSERT INTO incident_zoom_issue_schedule(issue_id,project_id,starts_at) VALUES(NEW.issue_id,NEW.project_id,new_time)
    ON CONFLICT(issue_id,project_id) DO UPDATE SET starts_at=least(incident_zoom_issue_schedule.starts_at,excluded.starts_at);
    RETURN NULL;
  END IF;
  SELECT starts_at INTO old_selected FROM incident_zoom_issue_schedule
  WHERE issue_id=OLD.issue_id AND project_id=OLD.project_id FOR UPDATE;
  IF old_selected IS DISTINCT FROM old_time THEN RETURN NULL; END IF;
  UPDATE incident_zoom_issue_schedule SET starts_at=next.starts_at FROM (
    SELECT coalesce(confirmed_at,starts_at) AS starts_at FROM incident_zoom_meetings
    WHERE issue_id=OLD.issue_id AND project_id=OLD.project_id
      AND (state='scheduled' OR (state IN ('failed','cancelling','rescheduling') AND remote_id IS NOT NULL))
    ORDER BY coalesce(confirmed_at,starts_at) LIMIT 1
  ) next WHERE issue_id=OLD.issue_id AND project_id=OLD.project_id;
  IF NOT FOUND THEN DELETE FROM incident_zoom_issue_schedule WHERE issue_id=OLD.issue_id AND project_id=OLD.project_id; END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER incident_zoom_project_schedule
  AFTER INSERT OR UPDATE OF state,confirmed_at,starts_at OR DELETE ON incident_zoom_meetings
  FOR EACH ROW EXECUTE FUNCTION incident_zoom_update_schedule();
