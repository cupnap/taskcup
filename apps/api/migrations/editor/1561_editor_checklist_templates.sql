CREATE TABLE checklist_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  items text[] NOT NULL CHECK (cardinality(items) BETWEEN 1 AND 100),
  created_by uuid REFERENCES users ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX checklist_template_name ON checklist_templates(project_id, lower(name));
CREATE INDEX checklist_template_order ON checklist_templates(project_id, name, id);
