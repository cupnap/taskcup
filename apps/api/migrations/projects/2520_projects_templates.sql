CREATE TABLE project_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  type text NOT NULL CHECK (type IN ('software','business')),
  management text NOT NULL CHECK (management IN ('company','team')),
  configuration jsonb NOT NULL
);
CREATE UNIQUE INDEX project_templates_by_name ON project_templates(lower(name));
CREATE INDEX project_templates_by_page ON project_templates(name,id);

CREATE TABLE project_team_configurations (
  project_id uuid PRIMARY KEY REFERENCES projects ON DELETE CASCADE,
  permission_scheme_id uuid NOT NULL UNIQUE REFERENCES permission_schemes ON DELETE CASCADE,
  type_scheme_id uuid NOT NULL UNIQUE REFERENCES issue_config_schemes ON DELETE CASCADE,
  priority_scheme_id uuid NOT NULL UNIQUE REFERENCES issue_config_schemes ON DELETE CASCADE,
  notification_scheme_id uuid NOT NULL UNIQUE REFERENCES notification_schemes ON DELETE CASCADE
);

ALTER TABLE issue_type_catalogue ADD COLUMN team_project_id uuid REFERENCES projects ON DELETE CASCADE;
DROP INDEX issue_type_catalogue_name;
CREATE UNIQUE INDEX issue_type_catalogue_name ON issue_type_catalogue(team_project_id,lower(name)) NULLS NOT DISTINCT WHERE retired_at IS NULL;

-- Site-wide default schemes may only project global types. Local types keep a
-- catalogue identity for hierarchy and workflow machinery within their project.
CREATE FUNCTION restrict_team_type_projection() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT FROM issue_type_catalogue c WHERE c.id=NEW.catalogue_id
    AND c.team_project_id IS NOT NULL AND c.team_project_id<>NEW.project_id) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER issue_types_team_projection BEFORE INSERT ON issue_types
  FOR EACH ROW EXECUTE FUNCTION restrict_team_type_projection();
