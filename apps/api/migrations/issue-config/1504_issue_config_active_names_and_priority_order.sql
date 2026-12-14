DROP INDEX issue_type_catalogue_name;
CREATE UNIQUE INDEX issue_type_catalogue_name ON issue_type_catalogue(lower(name)) WHERE retired_at IS NULL;

-- Old project-specific IDs remain in issue history and in the references
-- of issues being migrated. Only selectable types need unique names.
ALTER TABLE issue_types DROP CONSTRAINT issue_types_project_id_name_key;
CREATE UNIQUE INDEX issue_types_available_name ON issue_types(project_id, lower(name)) WHERE available;

DROP INDEX issue_priorities_name;
CREATE UNIQUE INDEX issue_priorities_name ON issue_priorities(lower(name)) WHERE retired_at IS NULL;

DROP INDEX issue_resolutions_name;
CREATE UNIQUE INDEX issue_resolutions_name ON issue_resolutions(lower(name)) WHERE retired_at IS NULL;

DROP INDEX issue_link_types_name;
CREATE UNIQUE INDEX issue_link_types_name ON issue_link_types(lower(name)) WHERE retired_at IS NULL;

CREATE OR REPLACE VIEW project_issue_priorities AS
SELECT a.project_id,p.id,p.name,p.position,
       p.description,p.icon,p.color,p.id=s.default_id AS is_default
FROM issue_config_projects a JOIN issue_config_schemes s ON s.id=a.priority_scheme_id
JOIN issue_priorities p ON (s.system_default OR p.id=ANY(s.member_ids)) AND p.retired_at IS NULL;
