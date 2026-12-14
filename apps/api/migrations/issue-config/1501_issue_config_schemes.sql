CREATE TABLE issue_config_schemes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('type-schemes','priority-schemes')),
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  member_ids uuid[] NOT NULL DEFAULT '{}',
  default_id uuid NOT NULL,
  system_default boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1,
  CHECK (system_default OR default_id=ANY(member_ids)),
  UNIQUE (id,kind)
);
CREATE UNIQUE INDEX issue_config_schemes_name ON issue_config_schemes(kind,lower(name));
CREATE UNIQUE INDEX issue_config_schemes_system ON issue_config_schemes(kind) WHERE system_default;

INSERT INTO issue_config_schemes(kind,name,default_id,system_default)
SELECT 'type-schemes','Типы задач по умолчанию',id,true FROM issue_type_catalogue WHERE name='Задача'
UNION ALL
SELECT 'priority-schemes','Приоритеты по умолчанию',id,true FROM issue_priorities WHERE is_default;

CREATE TABLE issue_config_projects (
  project_id uuid PRIMARY KEY REFERENCES projects ON DELETE CASCADE,
  type_scheme_id uuid NOT NULL,
  priority_scheme_id uuid NOT NULL,
  version integer NOT NULL DEFAULT 1,
  type_kind text GENERATED ALWAYS AS ('type-schemes') STORED,
  priority_kind text GENERATED ALWAYS AS ('priority-schemes') STORED,
  FOREIGN KEY (type_scheme_id,type_kind) REFERENCES issue_config_schemes(id,kind),
  FOREIGN KEY (priority_scheme_id,priority_kind) REFERENCES issue_config_schemes(id,kind)
);
CREATE INDEX issue_config_projects_types ON issue_config_projects(type_scheme_id);
CREATE INDEX issue_config_projects_priorities ON issue_config_projects(priority_scheme_id);

INSERT INTO issue_config_projects(project_id,type_scheme_id,priority_scheme_id)
SELECT p.id,t.id,r.id FROM projects p
CROSS JOIN issue_config_schemes t CROSS JOIN issue_config_schemes r
WHERE t.kind='type-schemes' AND t.system_default AND r.kind='priority-schemes' AND r.system_default;

CREATE VIEW project_issue_priorities AS
SELECT a.project_id,p.id,p.name,
       CASE WHEN s.system_default THEN p.position ELSE array_position(s.member_ids,p.id) END AS position,
       p.description,p.icon,p.color,p.id=s.default_id AS is_default
FROM issue_config_projects a JOIN issue_config_schemes s ON s.id=a.priority_scheme_id
JOIN issue_priorities p ON (s.system_default OR p.id=ANY(s.member_ids)) AND p.retired_at IS NULL;

-- The projection retains project-specific IDs for issue, workflow and field
-- contexts. Disabling a type leaves its identity available to old references.
CREATE FUNCTION issue_config_apply_types(project uuid) RETURNS void LANGUAGE sql AS $$
  UPDATE issue_types t SET is_default=false
  FROM issue_config_projects a JOIN issue_config_schemes s ON s.id=a.type_scheme_id
  WHERE t.project_id=project AND a.project_id=project AND t.is_default AND t.catalogue_id<>s.default_id;

  WITH scheme AS (
    SELECT s.* FROM issue_config_projects a JOIN issue_config_schemes s ON s.id=a.type_scheme_id
    WHERE a.project_id=project
  )
  INSERT INTO issue_types(project_id,catalogue_id,name,position,epic,subtask,is_default,available,icon,description)
  SELECT project,c.id,c.name,
    CASE WHEN s.system_default THEN c.position ELSE coalesce(array_position(s.member_ids,c.id),c.position) END,
    c.level='epic',c.level='subtask',c.id=s.default_id,true,c.icon,c.description
  FROM scheme s JOIN issue_type_catalogue c ON s.system_default OR c.id=ANY(s.member_ids)
  WHERE c.retired_at IS NULL
  ON CONFLICT (project_id,catalogue_id) DO UPDATE SET
    name=excluded.name,position=excluded.position,is_default=excluded.is_default,available=true,
    icon=excluded.icon,description=excluded.description
  WHERE (issue_types.name,issue_types.position,issue_types.is_default,issue_types.available,issue_types.icon,issue_types.description)
    IS DISTINCT FROM (excluded.name,excluded.position,excluded.is_default,excluded.available,excluded.icon,excluded.description);

  UPDATE issue_types t SET available=false
  FROM issue_config_projects a JOIN issue_config_schemes s ON s.id=a.type_scheme_id,
       issue_type_catalogue c
  WHERE a.project_id=project AND t.project_id=project AND c.id=t.catalogue_id AND t.available
    AND (c.retired_at IS NOT NULL OR (NOT s.system_default AND NOT c.id=ANY(s.member_ids)));
$$;

CREATE OR REPLACE FUNCTION init_project_issues(project uuid) RETURNS void LANGUAGE sql AS $$
  SELECT pg_advisory_xact_lock_shared(8351961);
  INSERT INTO issue_config_projects(project_id,type_scheme_id,priority_scheme_id)
  SELECT project,t.id,r.id FROM issue_config_schemes t CROSS JOIN issue_config_schemes r
  WHERE t.kind='type-schemes' AND t.system_default AND r.kind='priority-schemes' AND r.system_default;
  SELECT issue_config_apply_types(project);
  INSERT INTO issue_statuses(project_id,name,category,position,is_default) VALUES
    (project,'К выполнению','todo',1,true), (project,'В работе','in_progress',2,false),
    (project,'Готово','done',3,false);
  INSERT INTO issue_counters(project_id) VALUES (project);
$$;
