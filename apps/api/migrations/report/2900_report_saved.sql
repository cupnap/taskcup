CREATE TABLE report_saved (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  layout jsonb NOT NULL CHECK (jsonb_typeof(layout) = 'object'),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0)
);

CREATE INDEX report_saved_project_owner_cursor ON report_saved(project_id, owner_id, id);
