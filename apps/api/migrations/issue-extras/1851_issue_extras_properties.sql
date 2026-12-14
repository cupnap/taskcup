CREATE TABLE issue_properties (
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  key varchar(255) NOT NULL,
  value jsonb NOT NULL,
  PRIMARY KEY (issue_id,key)
);

CREATE TABLE project_properties (
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  key varchar(255) NOT NULL,
  value jsonb NOT NULL,
  PRIMARY KEY (project_id,key)
);

CREATE TABLE user_properties (
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  key varchar(255) NOT NULL,
  value jsonb NOT NULL,
  PRIMARY KEY (user_id,key)
);

CREATE TABLE app_properties (
  installation_id uuid NOT NULL REFERENCES plugin_installations ON DELETE CASCADE,
  key varchar(255) NOT NULL,
  value jsonb NOT NULL,
  PRIMARY KEY (installation_id,key)
);

CREATE TABLE issue_remote_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  global_id varchar(255),
  data jsonb NOT NULL,
  UNIQUE (issue_id,global_id)
);
CREATE INDEX issue_remote_links_by_issue ON issue_remote_links(issue_id,id);
CREATE INDEX issue_remote_links_by_global_id ON issue_remote_links(global_id,issue_id) WHERE global_id IS NOT NULL;
