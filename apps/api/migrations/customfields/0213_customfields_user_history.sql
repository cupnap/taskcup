-- Legacy user fields saved only the account IDs. Capture their kinds and names
-- while the definitions still exist, including entries in older combined edits.
CREATE FUNCTION pg_temp.customfield_user_history(input jsonb) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN jsonb_typeof(input)='string' THEN to_jsonb((
    SELECT jsonb_agg(
      CASE WHEN names.labels IS NULL THEN entry ELSE entry || jsonb_build_object(
        'kind',d.kind,
        'displayValue',CASE WHEN d.kind='user' THEN names.labels->0 ELSE names.labels END
      ) END ORDER BY e.ordinal
    )::text
    FROM jsonb_array_elements((input#>>'{}')::jsonb) WITH ORDINALITY e(entry,ordinal)
    LEFT JOIN customfield_definitions d ON d.id=(entry->>'id')::uuid AND d.kind IN ('user','users')
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(u.name ORDER BY person.ordinal) AS labels
      FROM jsonb_array_elements_text(CASE
        WHEN d.kind='user' AND jsonb_typeof(entry->'value')='string' THEN jsonb_build_array(entry->'value')
        WHEN d.kind='users' AND jsonb_typeof(entry->'value')='array' THEN entry->'value'
        ELSE '[]'::jsonb END) WITH ORDINALITY person(id,ordinal)
      LEFT JOIN users u ON u.id=CASE WHEN pg_input_is_valid(person.id,'uuid') THEN person.id::uuid END
      HAVING count(*)=count(u.id)
    ) names ON true
  )) ELSE input END
$$;

WITH snapshots AS MATERIALIZED (
  SELECT id, pg_temp.customfield_user_history(old_value) AS before,
         pg_temp.customfield_user_history(new_value) AS after
  FROM issue_history WHERE field='customFields' OR field LIKE 'customFields.%'
)
UPDATE issue_history h SET old_value=s.before,new_value=s.after
FROM snapshots s WHERE h.id=s.id AND (h.old_value,h.new_value) IS DISTINCT FROM (s.before,s.after);

DROP FUNCTION pg_temp.customfield_user_history(jsonb);
