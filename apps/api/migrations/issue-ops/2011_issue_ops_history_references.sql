ALTER TABLE issue_history ADD COLUMN reference_project_id uuid;

CREATE OR REPLACE FUNCTION customfield_history_snapshot(
  snapshot jsonb, project uuid, issue_type uuid, readable_projects text[]
)
RETURNS jsonb LANGUAGE sql STABLE PARALLEL SAFE AS $$
  WITH parsed AS (
    SELECT CASE WHEN jsonb_typeof(snapshot)='string' AND pg_input_is_valid(snapshot#>>'{}','jsonb')
      THEN (snapshot#>>'{}')::jsonb END AS value
  )
  SELECT CASE WHEN jsonb_typeof(value)='array' THEN
    to_jsonb(coalesce((
      SELECT jsonb_agg(entry ORDER BY ordinal)::text
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(value)='array' THEN value ELSE '[]'::jsonb END)
        WITH ORDINALITY h(entry,ordinal)
      LEFT JOIN customfield_definitions d ON d.id=CASE WHEN pg_input_is_valid(entry->>'id','uuid')
        THEN (entry->>'id')::uuid END
      WHERE coalesce(entry->>'kind','')<>'hidden-switch'
        AND (d.id IS NULL OR customfield_visible(d,project,issue_type))
        AND (coalesce(entry->>'kind',d.kind,'')<>'project' OR entry->>'value' IS NULL
          OR entry->>'value'=ANY(readable_projects))
    ),'[]'))
    ELSE snapshot END
  FROM parsed
$$;
