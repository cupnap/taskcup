CREATE TABLE mail_template_overrides (
  project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('notification','digest')),
  language text NOT NULL CHECK (language IN ('ru','en')),
  event_key text CHECK (event_key IS NULL OR (kind='notification' AND length(event_key) BETWEEN 1 AND 43)),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  template jsonb CHECK (jsonb_typeof(template) = 'object'),
  CHECK (project_id IS NOT NULL OR event_key IS NOT NULL),
  UNIQUE NULLS NOT DISTINCT (project_id,kind,language,event_key)
);
