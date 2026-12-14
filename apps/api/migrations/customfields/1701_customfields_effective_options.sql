CREATE FUNCTION customfield_options(d customfield_definitions, project uuid, issue_type uuid)
RETURNS jsonb LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT coalesce((
    SELECT c.options FROM customfield_contexts c WHERE c.field_id=d.id
      AND customfield_context_matches(c.project_ids,c.type_ids,project,issue_type)
    ORDER BY c.id LIMIT 1
  ),d.options)
$$;
