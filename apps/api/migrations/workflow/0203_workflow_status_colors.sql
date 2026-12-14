ALTER TABLE issue_statuses ADD COLUMN color text NOT NULL DEFAULT '#64748b'
  CHECK (color ~ '^#[[:xdigit:]]{6}$');

UPDATE issue_statuses s SET color=definition.color
FROM workflow_schemes w, jsonb_to_recordset(w.live->'statuses') AS definition(id uuid, color text)
WHERE s.project_id=w.project_id AND s.id=definition.id;

-- A new project's issue options exist before its initial workflow is installed.
CREATE FUNCTION workflow_init_colors() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE issue_statuses s SET color=definition.color
  FROM jsonb_to_recordset(NEW.live->'statuses') AS definition(id uuid, color text)
  WHERE s.project_id=NEW.project_id AND s.id=definition.id;
  RETURN NEW;
END;
$$;
CREATE TRIGGER workflow_scheme_created AFTER INSERT ON workflow_schemes
  FOR EACH ROW EXECUTE FUNCTION workflow_init_colors();
