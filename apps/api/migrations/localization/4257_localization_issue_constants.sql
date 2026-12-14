ALTER TABLE issue_type_catalogue ADD COLUMN translations jsonb NOT NULL DEFAULT '{}';
ALTER TABLE issue_priorities ADD COLUMN translations jsonb NOT NULL DEFAULT '{}';
ALTER TABLE issue_resolutions ADD COLUMN translations jsonb NOT NULL DEFAULT '{}';
ALTER TABLE issue_statuses ADD COLUMN translations jsonb NOT NULL DEFAULT '{}';
ALTER TABLE workflow_retired_statuses ADD COLUMN translations jsonb NOT NULL DEFAULT '{}';

CREATE OR REPLACE VIEW issue_status_history_names AS
  SELECT id,project_id,name,NULL::timestamptz AS retired_at,translations FROM issue_statuses
  UNION ALL
  SELECT id,project_id,name,retired_at,translations FROM workflow_retired_statuses;

CREATE OR REPLACE VIEW project_issue_priorities AS
SELECT a.project_id,p.id,p.name,p.position,
       p.description,p.icon,p.color,p.id=s.default_id AS is_default,p.translations
FROM issue_config_projects a JOIN issue_config_schemes s ON s.id=a.priority_scheme_id
JOIN issue_priorities p ON (s.system_default OR p.id=ANY(s.member_ids)) AND p.retired_at IS NULL;

CREATE FUNCTION localization_constant_value(translations jsonb, locale text, property text, original text)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT coalesce(translations->locale->>property, original)
$$;
