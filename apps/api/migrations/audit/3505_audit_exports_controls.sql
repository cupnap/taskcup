ALTER TABLE audit_entries ADD COLUMN row_count integer, ADD COLUMN export_filter text;

CREATE OR REPLACE FUNCTION taskcup_audit_covered() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  levels constant text[] := ARRAY['off','base','advanced','full'];
  configured text;
  stream boolean;
  area text := taskcup_audit_area(NEW.action,NEW.route);
BEGIN
  SELECT coverage->>area,stream_enabled INTO configured,stream FROM audit_settings WHERE singleton;
  -- Changes that weaken auditing or detection stay recorded at every coverage level.
  IF array_position(levels,coalesce(configured,'advanced')) < array_position(levels,NEW.coverage_level)
      AND NEW.action <> 'audit.manage' AND NEW.event IS DISTINCT FROM 'detectionWeakened' THEN
    RETURN NULL;
  END IF;
  IF stream THEN
    INSERT INTO outbox_events(type,payload) VALUES('audit.entry.recorded',
      jsonb_build_object('id',NEW.id,'area',area,'action',NEW.action,'outcome',NEW.outcome));
  END IF;
  RETURN NEW;
END
$$;
