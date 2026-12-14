CREATE FUNCTION workflow_edge_uses_field(edge jsonb, field_id text) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT coalesce(edge->'requiredFields' ? field_id, false)
      OR coalesce(edge->'screenFields' ? field_id, false)
      OR EXISTS (
        SELECT FROM jsonb_array_elements(
          coalesce(edge->'conditions','[]') || coalesce(edge->'validators','[]') || coalesce(edge->'postFunctions','[]')
        ) rule
        WHERE rule->>'field'=field_id OR rule->>'source'=field_id OR rule#>>'{target,field}'=field_id
      )
$$;
