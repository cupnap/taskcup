CREATE TABLE project_issue_categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  name varchar(120) NOT NULL CHECK (length(btrim(name)) > 0),
  color varchar(7) NOT NULL CHECK (color ~ '^#[a-f0-9]{6}$'),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  retiring boolean NOT NULL DEFAULT false,
  UNIQUE (project_id,id)
);
CREATE UNIQUE INDEX project_issue_categories_name ON project_issue_categories(project_id, lower(name));
CREATE INDEX project_issue_categories_options ON project_issue_categories(project_id,name,id) WHERE NOT retiring;

CREATE TABLE issue_categories (
  issue_id uuid PRIMARY KEY,
  project_id uuid NOT NULL,
  category_id uuid NOT NULL,
  issue_number integer NOT NULL,
  FOREIGN KEY (project_id,issue_id) REFERENCES issues(project_id,id) ON DELETE CASCADE,
  FOREIGN KEY (project_id,category_id) REFERENCES project_issue_categories(project_id,id) ON DELETE CASCADE
);
CREATE INDEX issue_categories_category ON issue_categories(category_id,issue_id);
CREATE INDEX issue_categories_number ON issue_categories(category_id,issue_number,issue_id);
CREATE INDEX issue_categories_project ON issue_categories(project_id,issue_id);

CREATE TABLE category_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES users,
  source_id uuid NOT NULL,
  moves jsonb NOT NULL,
  event jsonb NOT NULL,
  step integer NOT NULL DEFAULT 0,
  cursor uuid,
  processed integer NOT NULL DEFAULT 0 CHECK (processed >= 0),
  total integer NOT NULL CHECK (total >= 0),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','completed','failed')),
  attempts integer NOT NULL DEFAULT 0,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ready_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_batch_at timestamptz
);
CREATE UNIQUE INDEX category_transfers_projects ON category_transfers(project_id) WHERE state <> 'completed';
CREATE INDEX category_transfers_ready ON category_transfers(last_batch_at,created_at,id)
  WHERE state IN ('queued','running');
