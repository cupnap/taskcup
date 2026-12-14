-- Index only the UTC day, on a separate table. Edits on the same UTC day
-- leave this projection untouched and can still be HOT on the issue heap.
-- A standby promotion or crash can discard this derived data. The readiness
-- row is lost with it, so reads use the live issues until the backfill finishes.
CREATE UNLOGGED TABLE dashboard_calendar_updates (
  issue_id uuid NOT NULL,
  project_id uuid NOT NULL,
  utc_day date NOT NULL,
  CONSTRAINT dashboard_calendar_project_update_day PRIMARY KEY (project_id,utc_day,issue_id)
);
CREATE UNLOGGED TABLE dashboard_calendar_projection_ready (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  complete boolean NOT NULL
);

CREATE FUNCTION dashboard_sync_calendar_update() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  previous_day date;
  next_day date;
BEGIN
  IF TG_OP='TRUNCATE' THEN
    TRUNCATE dashboard_calendar_updates;
    RETURN NULL;
  END IF;
  IF TG_OP<>'INSERT' AND OLD.deleted_at IS NULL AND OLD.archived_at IS NULL THEN
    previous_day := (OLD.updated_at AT TIME ZONE 'UTC')::date;
  END IF;
  IF TG_OP<>'DELETE' AND NEW.deleted_at IS NULL AND NEW.archived_at IS NULL THEN
    next_day := (NEW.updated_at AT TIME ZONE 'UTC')::date;
  END IF;
  IF next_day IS NULL THEN
    IF previous_day IS NOT NULL THEN
      DELETE FROM dashboard_calendar_updates WHERE project_id=OLD.project_id AND utc_day=previous_day AND issue_id=OLD.id;
    END IF;
    RETURN NULL;
  END IF;
  IF previous_day IS NOT NULL THEN
    IF previous_day=next_day AND OLD.project_id=NEW.project_id THEN
      RETURN NULL;
    END IF;
    -- Issue writes and the backfill lock the source row before changing its projection.
    UPDATE dashboard_calendar_updates SET project_id=NEW.project_id,utc_day=next_day
      WHERE project_id=OLD.project_id AND utc_day=previous_day AND issue_id=OLD.id;
    IF FOUND THEN RETURN NULL; END IF;
  END IF;
  INSERT INTO dashboard_calendar_updates(issue_id,project_id,utc_day) VALUES (NEW.id,NEW.project_id,next_day)
    ON CONFLICT (project_id,utc_day,issue_id) DO NOTHING;
  RETURN NULL;
END
$$;
CREATE TRIGGER dashboard_sync_calendar_update
  AFTER INSERT OR UPDATE OF updated_at,project_id,archived_at,deleted_at OR DELETE ON issues
  FOR EACH ROW EXECUTE FUNCTION dashboard_sync_calendar_update();
CREATE TRIGGER dashboard_truncate_calendar_updates AFTER TRUNCATE ON issues
  FOR EACH STATEMENT EXECUTE FUNCTION dashboard_sync_calendar_update();

INSERT INTO core_backfills(name,completed_at) SELECT 'dashboard.calendar_updates',
  CASE WHEN EXISTS (SELECT FROM issues WHERE deleted_at IS NULL AND archived_at IS NULL) THEN NULL ELSE now() END;
INSERT INTO dashboard_calendar_projection_ready(complete)
  SELECT true FROM core_backfills WHERE name='dashboard.calendar_updates' AND completed_at IS NOT NULL;
