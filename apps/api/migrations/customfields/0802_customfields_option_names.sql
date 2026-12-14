CREATE TABLE customfield_option_names (
  field_id uuid NOT NULL REFERENCES customfield_definitions(id) ON DELETE CASCADE,
  option_id uuid NOT NULL,
  name text NOT NULL,
  PRIMARY KEY (field_id,option_id,name)
);

-- Recover labels captured in issue history before the option-name journal existed.
INSERT INTO customfield_option_names(field_id,option_id,name)
SELECT d.id,CASE WHEN pg_input_is_valid(option.id,'uuid') THEN option.id::uuid END,label.name
FROM issue_history h
CROSS JOIN LATERAL (VALUES (h.old_value),(h.new_value)) snapshot(value)
CROSS JOIN LATERAL jsonb_array_elements(CASE
  WHEN jsonb_typeof(snapshot.value)='string' THEN (snapshot.value#>>'{}')::jsonb
  ELSE '[]'::jsonb END) entry
JOIN customfield_definitions d ON d.id::text=entry->>'id'
CROSS JOIN LATERAL jsonb_array_elements_text(CASE jsonb_typeof(entry->'value')
  WHEN 'array' THEN entry->'value' WHEN 'string' THEN jsonb_build_array(entry->'value') ELSE '[]'::jsonb END)
  WITH ORDINALITY option(id,position)
JOIN LATERAL jsonb_array_elements_text(CASE jsonb_typeof(entry->'displayValue')
  WHEN 'array' THEN entry->'displayValue' WHEN 'string' THEN jsonb_build_array(entry->'displayValue') ELSE '[]'::jsonb END)
  WITH ORDINALITY label(name,position) USING (position)
WHERE (h.field='customFields' OR h.field LIKE 'customFields.%')
  AND entry->>'kind' IN ('select','multiselect')
  AND pg_input_is_valid(option.id,'uuid') AND label.name IS NOT NULL AND label.name<>'—'
ON CONFLICT DO NOTHING;
