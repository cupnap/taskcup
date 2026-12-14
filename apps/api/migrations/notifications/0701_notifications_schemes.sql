CREATE TABLE notification_schemes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  version integer NOT NULL DEFAULT 1,
  rules jsonb NOT NULL
);

INSERT INTO notification_schemes(id,name,rules) VALUES (
  '00000000-0000-4000-8000-000000000007', 'По умолчанию',
  '{
    "created": ["watchers","assignee","author"],
    "assigned": ["watchers","assignee","author"],
    "statusChanged": ["watchers","assignee","author"],
    "commented": ["watchers","assignee","author"],
    "updated": ["watchers","assignee","author"],
    "mentioned": ["mentioned"]
  }'
);

ALTER TABLE projects
  ADD COLUMN notification_scheme_id uuid NOT NULL REFERENCES notification_schemes
    DEFAULT '00000000-0000-4000-8000-000000000007',
  ADD COLUMN notification_rules jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN notification_scheme_version integer NOT NULL DEFAULT 1;
CREATE INDEX projects_by_notification_scheme ON projects(notification_scheme_id);
