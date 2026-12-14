CREATE TABLE issue_screens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  tabs jsonb NOT NULL,
  required text[] NOT NULL DEFAULT '{}',
  version integer NOT NULL DEFAULT 1 CHECK (version > 0)
);
CREATE UNIQUE INDEX issue_screens_name ON issue_screens(lower(name));

CREATE TABLE issue_screen_schemes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  default_screen_id uuid NOT NULL REFERENCES issue_screens,
  create_screen_id uuid REFERENCES issue_screens,
  edit_screen_id uuid REFERENCES issue_screens,
  view_screen_id uuid REFERENCES issue_screens,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0)
);
CREATE UNIQUE INDEX issue_screen_schemes_name ON issue_screen_schemes(lower(name));

CREATE TABLE issue_type_screen_schemes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  default_scheme_id uuid NOT NULL REFERENCES issue_screen_schemes,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0)
);
CREATE UNIQUE INDEX issue_type_screen_schemes_name ON issue_type_screen_schemes(lower(name));

CREATE TABLE issue_type_screen_mappings (
  type_scheme_id uuid NOT NULL REFERENCES issue_type_screen_schemes ON DELETE CASCADE,
  type_id uuid NOT NULL REFERENCES issue_type_catalogue ON DELETE CASCADE,
  screen_scheme_id uuid NOT NULL REFERENCES issue_screen_schemes,
  PRIMARY KEY (type_scheme_id,type_id)
);
CREATE INDEX issue_type_screen_mapping_scheme ON issue_type_screen_mappings(screen_scheme_id);

-- An unassigned project keeps the built-in screens and the existing behavior of
-- issue writes, including defaults and custom field contexts. No issue rows move.
CREATE TABLE project_screen_schemes (
  project_id uuid PRIMARY KEY REFERENCES projects ON DELETE CASCADE,
  scheme_id uuid REFERENCES issue_type_screen_schemes,
  version integer NOT NULL CHECK (version > 0)
);
CREATE INDEX project_screen_scheme_assignment ON project_screen_schemes(scheme_id);

CREATE TABLE issue_screen_layouts (
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  type_id uuid NOT NULL,
  fields jsonb NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  PRIMARY KEY (project_id,type_id),
  FOREIGN KEY (project_id,type_id) REFERENCES issue_types(project_id,id) ON DELETE CASCADE
);

CREATE TABLE issue_screen_pins (
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  fields text[] NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  PRIMARY KEY (project_id,user_id)
);
