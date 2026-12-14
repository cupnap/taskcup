CREATE FUNCTION screens_remove_custom_fields(removed text[]) RETURNS void LANGUAGE sql AS $$
  UPDATE issue_screens s
  SET tabs = (
    SELECT jsonb_agg(jsonb_set(tab, '{fields}', (
      SELECT coalesce(jsonb_agg(field ORDER BY field_order), '[]'::jsonb)
      FROM jsonb_array_elements_text(tab->'fields') WITH ORDINALITY f(field, field_order)
      WHERE NOT (field=ANY(removed))
    )) ORDER BY tab_order)
    FROM jsonb_array_elements(s.tabs) WITH ORDINALITY t(tab, tab_order)
  ),
  required = ARRAY(SELECT field FROM unnest(s.required) AS field WHERE NOT (field=ANY(removed)))
  -- Deleting a field can be reconciled with a form already open at this
  -- version. Screen saves drop the old field and return a warning.
  WHERE s.required && removed OR EXISTS (
    SELECT FROM jsonb_array_elements(s.tabs) t(tab)
    WHERE (tab->'fields') ?| removed
  );
$$;

SELECT screens_remove_custom_fields(ARRAY(
  SELECT DISTINCT f.field
  FROM issue_screens s
  CROSS JOIN LATERAL (
    SELECT field FROM unnest(s.required) f(field)
    UNION ALL
    SELECT field FROM jsonb_array_elements(s.tabs) t(tab)
    CROSS JOIN LATERAL jsonb_array_elements_text(tab->'fields') f(field)
  ) f
  WHERE pg_input_is_valid(f.field, 'uuid') AND NOT EXISTS (
    SELECT FROM customfield_definitions d WHERE d.id::text=f.field
      AND d.owner_project_id IS NULL AND d.kind<>'hidden-switch'
      AND NOT EXISTS (
        SELECT FROM customfield_transfers tr WHERE tr.field_id=d.id AND tr.delete_field AND tr.state<>'completed'
      )
  )
));
