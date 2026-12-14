CREATE TABLE import_saved_mappings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  name text NOT NULL,
  mapping jsonb NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE NULLS NOT DISTINCT (owner_id, project_id, name)
);

CREATE INDEX import_saved_mappings_page ON import_saved_mappings (owner_id, project_id, name, id);
