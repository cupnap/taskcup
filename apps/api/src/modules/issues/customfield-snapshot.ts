function snapshotArray(value: string) {
  const decoded = `(${value} #>> '{}')`;
  return `CASE WHEN jsonb_typeof(${value})='string' AND pg_input_is_valid(${decoded},'jsonb')
    THEN CASE WHEN jsonb_typeof(${decoded}::jsonb)='array' THEN ${decoded}::jsonb END END`;
}

const scalarKinds = "('text','textarea','number','date','datetime','select','multiselect','labels','url','cascade','radio','checkboxes','readonly')";

// The query supplies i (the issue) and customfield_reference_projects scoped to the reader.
export function customFieldHistorySnapshot(field: string, value: string) {
  return `CASE
    WHEN ${snapshotArray(value)} IS NOT NULL
    THEN customfield_history_snapshot(${value},i.project_id,i.type_id,ARRAY(SELECT id::text FROM customfield_reference_projects))
    WHEN EXISTS (
      SELECT FROM customfield_definitions d WHERE d.id=CASE WHEN pg_input_is_valid(substr(${field},14),'uuid') THEN substr(${field},14)::uuid END
        AND d.kind IN ${scalarKinds}
        AND customfield_visible(d,i.project_id,i.type_id)
    ) THEN ${value}
    ELSE to_jsonb('[]'::text) END`;
}

// For a single issue, cache each definition's kind and access decision before scanning history.
export const historyFieldAccess = `SELECT coalesce(jsonb_object_agg(d.id,jsonb_build_object(
  'kind',d.kind,'visible',customfield_visible(d,i.project_id,i.type_id))), '{}'::jsonb) AS fields
  FROM activity_issue i CROSS JOIN customfield_definitions d`;

const definition = (id: string) => `((SELECT fields FROM history_field_access) ->
  CASE WHEN pg_input_is_valid(${id},'uuid') THEN (${id})::uuid::text END)`;

export const historyFieldVisible = (field: string) =>
  `((${definition(`substr(${field},14)`)}->>'visible')::boolean IS NOT FALSE)`;

export function scopedCustomFieldHistorySnapshot(field: string, value: string) {
  const own = definition(`substr(${field},14)`);
  return `(SELECT CASE WHEN snapshot IS NOT NULL THEN to_jsonb(coalesce((
      SELECT jsonb_agg(entry ORDER BY ordinal)::text
      FROM jsonb_array_elements(snapshot) WITH ORDINALITY AS h(entry,ordinal)
      CROSS JOIN LATERAL (SELECT ${definition("entry->>'id'")} AS field) d
      WHERE coalesce(entry->>'kind','')<>'hidden-switch'
        AND (d.field->>'visible')::boolean IS NOT FALSE
        AND (coalesce(entry->>'kind',d.field->>'kind','')<>'project' OR entry->>'value' IS NULL
          OR entry->>'value' IN (SELECT id::text FROM customfield_reference_projects))
    ),'[]')) WHEN (${own}->>'visible')::boolean AND ${own}->>'kind' IN ${scalarKinds}
      THEN ${value} ELSE to_jsonb('[]'::text) END
    FROM (SELECT ${snapshotArray(value)} AS snapshot) parsed)`;
}
