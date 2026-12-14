CREATE TABLE project_components (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  name varchar(120) NOT NULL CHECK (length(btrim(name)) > 0),
  description text NOT NULL DEFAULT '',
  lead_id uuid REFERENCES users(id) ON DELETE SET NULL,
  default_assignee text NOT NULL DEFAULT 'projectDefault'
    CHECK (default_assignee IN ('projectDefault','projectLead','componentLead','unassigned')),
  archived boolean NOT NULL DEFAULT false,
  UNIQUE (project_id,id)
);
CREATE UNIQUE INDEX project_components_name ON project_components(project_id,lower(name));
CREATE INDEX project_components_lead ON project_components(lead_id,project_id) WHERE lead_id IS NOT NULL;

CREATE TABLE issue_components (
  project_id uuid NOT NULL,
  issue_id uuid NOT NULL,
  component_id uuid NOT NULL,
  PRIMARY KEY (issue_id,component_id),
  FOREIGN KEY (project_id,issue_id) REFERENCES issues(project_id,id) ON DELETE CASCADE,
  FOREIGN KEY (project_id,component_id) REFERENCES project_components(project_id,id) ON DELETE CASCADE
);
CREATE INDEX issue_components_by_component ON issue_components(component_id,issue_id);
CREATE INDEX issue_components_by_project_issue ON issue_components(project_id,issue_id);

ALTER TABLE projects ADD COLUMN component_default_to_lead boolean NOT NULL DEFAULT false;
