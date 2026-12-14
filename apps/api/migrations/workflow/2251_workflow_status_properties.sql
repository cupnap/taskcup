CREATE FUNCTION workflow_status_properties(scheme jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT coalesce(jsonb_object_agg(status->>'id',status->'properties'),'{}'::jsonb)
  FROM jsonb_array_elements(scheme->'statuses') status WHERE status ? 'properties'
$$;

ALTER TABLE workflow_schemes ADD COLUMN status_properties jsonb
  GENERATED ALWAYS AS (workflow_status_properties(live)) STORED;
