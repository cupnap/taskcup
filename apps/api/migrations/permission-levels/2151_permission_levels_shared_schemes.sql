CREATE TABLE issue_security_schemes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  description text NOT NULL DEFAULT '',
  version integer NOT NULL DEFAULT 1
);
CREATE TABLE issue_security_scheme_levels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scheme_id uuid NOT NULL REFERENCES issue_security_schemes ON DELETE CASCADE,
  name text NOT NULL,
  principals text[] NOT NULL,
  UNIQUE(scheme_id,name),
  UNIQUE(scheme_id,id)
);
CREATE TABLE project_issue_security_schemes (
  project_id uuid PRIMARY KEY REFERENCES projects ON DELETE CASCADE,
  scheme_id uuid NOT NULL REFERENCES issue_security_schemes ON DELETE RESTRICT
);
CREATE INDEX project_issue_security_schemes_by_scheme ON project_issue_security_schemes(scheme_id);
ALTER TABLE permission_levels
  ADD COLUMN scheme_level_id uuid REFERENCES issue_security_scheme_levels ON DELETE RESTRICT,
  ADD CONSTRAINT permission_levels_scheme_binding UNIQUE(project_id,scheme_level_id);
