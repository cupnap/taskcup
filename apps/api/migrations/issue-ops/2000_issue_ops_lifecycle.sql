ALTER TABLE issues ADD COLUMN archived_at timestamptz;
ALTER TABLE issues ADD COLUMN trash_root uuid;

CREATE TABLE issue_ops_key_aliases (
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  number integer NOT NULL,
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  PRIMARY KEY (project_id,number)
);
CREATE INDEX issue_ops_key_aliases_issue ON issue_ops_key_aliases(issue_id);

CREATE TABLE issue_ops_description_templates (
  project_id uuid NOT NULL,
  type_id uuid NOT NULL,
  description text NOT NULL CHECK (length(description)<=20000),
  PRIMARY KEY (project_id,type_id),
  FOREIGN KEY (project_id,type_id) REFERENCES issue_types(project_id,id) ON DELETE CASCADE
);
