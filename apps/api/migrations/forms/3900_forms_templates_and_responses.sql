CREATE TABLE form_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  type_id uuid NOT NULL,
  name text NOT NULL,
  description text NOT NULL,
  fields jsonb NOT NULL,
  access text NOT NULL CHECK (access IN ('limited','organization','public')),
  reporter_id uuid REFERENCES users(id) ON DELETE SET NULL,
  enabled boolean NOT NULL,
  lock_on_submit boolean NOT NULL,
  collector jsonb,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  deleted_at timestamptz
);
CREATE INDEX form_templates_project_name ON form_templates (project_id,name,id) WHERE deleted_at IS NULL;

CREATE TABLE issue_forms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issue_id uuid NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  template_id uuid NOT NULL REFERENCES form_templates(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text NOT NULL,
  fields jsonb NOT NULL,
  answers jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL CHECK (status IN ('open','submitted','locked')),
  lock_on_submit boolean NOT NULL,
  submitter_email text,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX issue_forms_issue_page ON issue_forms (issue_id,created_at,id);
