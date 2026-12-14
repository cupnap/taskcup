CREATE FUNCTION issue_config_lock_hierarchy_types(project uuid, target_scheme uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  -- Use the same keys and order as lockHierarchyTypes(). Hold the existing
  -- projections and the destination types before reading or updating levels.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('issue-hierarchy.type:' || types.id::text,0))
  FROM (
    SELECT t.catalogue_id AS id FROM issue_types t WHERE t.project_id=project
    UNION
    SELECT c.id FROM issue_config_schemes s JOIN issue_type_catalogue c ON s.system_default OR c.id=ANY(s.member_ids)
    WHERE s.id=target_scheme AND c.retired_at IS NULL
    ORDER BY id
  ) types;
END;
$$;

CREATE OR REPLACE FUNCTION issue_config_apply_types(project uuid) RETURNS void LANGUAGE sql AS $$
  SELECT issue_config_lock_hierarchy_types(project,(
    SELECT a.type_scheme_id FROM issue_config_projects a WHERE a.project_id=project
  ));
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
