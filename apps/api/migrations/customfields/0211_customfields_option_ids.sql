-- Keep the configured order and assign each legacy label one permanent identity.
CREATE TEMP TABLE customfield_option_map ON COMMIT DROP AS
SELECT d.id AS field_id, label, ordinal, gen_random_uuid()::text AS option_id
FROM customfield_definitions d, unnest(d.options) WITH ORDINALITY AS o(label,ordinal);
CREATE UNIQUE INDEX ON customfield_option_map(field_id,label);

-- Retired options may occur only in history. Give them IDs too, while
-- keeping them out of the live configuration.
WITH retired AS (
  SELECT DISTINCT d.id,l.label
  FROM issue_history h
  CROSS JOIN LATERAL (VALUES (h.old_value),(h.new_value)) side(snapshot)
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(side.snapshot)='string'
    AND (h.field='customFields' OR h.field LIKE 'customFields.%')
    THEN (side.snapshot#>>'{}')::jsonb ELSE '[]' END) e(entry)
  JOIN customfield_definitions d ON d.id=(entry->>'id')::uuid AND d.kind IN ('select','multiselect')
  CROSS JOIN LATERAL jsonb_array_elements_text(CASE jsonb_typeof(entry->'value')
    WHEN 'array' THEN entry->'value' WHEN 'string' THEN jsonb_build_array(entry->'value') ELSE '[]' END) l(label)
  WHERE h.field='customFields' OR h.field LIKE 'customFields.%'
)
INSERT INTO customfield_option_map(field_id,label,option_id)
SELECT id,label,gen_random_uuid()::text FROM retired WHERE label IS NOT NULL
ON CONFLICT(field_id,label) DO NOTHING;

CREATE FUNCTION pg_temp.choice_ids(field uuid, input jsonb) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT CASE jsonb_typeof(input)
    WHEN 'string' THEN coalesce((SELECT to_jsonb(option_id) FROM customfield_option_map
      WHERE field_id=field AND label=input#>>'{}'),input)
    WHEN 'array' THEN (SELECT coalesce(jsonb_agg(coalesce(o.option_id,v.label) ORDER BY v.ordinal),'[]')
      FROM jsonb_array_elements_text(input) WITH ORDINALITY v(label,ordinal)
      LEFT JOIN customfield_option_map o ON o.field_id=field AND o.label=v.label)
    ELSE input END
$$;

ALTER TABLE customfield_definitions ADD COLUMN choices jsonb NOT NULL DEFAULT '[]';
UPDATE customfield_definitions d SET
  choices=(SELECT jsonb_agg(jsonb_build_object('id',option_id,'name',label) ORDER BY ordinal)
           FROM customfield_option_map WHERE field_id=d.id AND ordinal IS NOT NULL),
  default_value=pg_temp.choice_ids(d.id,d.default_value)
WHERE cardinality(options)>0;
ALTER TABLE customfield_definitions DROP COLUMN options;
ALTER TABLE customfield_definitions RENAME choices TO options;

WITH converted AS (
  SELECT v.issue_id,v.field_id,pg_temp.choice_ids(v.field_id,v.value) AS value,d.kind
  FROM customfield_values v JOIN customfield_definitions d ON d.id=v.field_id
  WHERE d.kind IN ('select','multiselect')
)
UPDATE customfield_values v SET value=c.value,
  text_value=CASE WHEN c.kind='select' THEN c.value#>>'{}' END,
  list_value=CASE WHEN c.kind='multiselect' THEN ARRAY(SELECT jsonb_array_elements_text(c.value)) END
FROM converted c WHERE v.issue_id=c.issue_id AND v.field_id=c.field_id;

-- t2 stored each side of an edit as a serialized array of named snapshots.
CREATE FUNCTION pg_temp.choice_history(input jsonb) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN jsonb_typeof(input)='string' THEN to_jsonb((
    SELECT jsonb_agg(CASE WHEN d.id IS NOT NULL THEN entry || jsonb_build_object(
      'kind',d.kind,'value',pg_temp.choice_ids(d.id,entry->'value'),'displayValue',entry->'value')
      ELSE entry END ORDER BY ordinal)::text
    FROM jsonb_array_elements((input#>>'{}')::jsonb) WITH ORDINALITY e(entry,ordinal)
    LEFT JOIN customfield_definitions d ON d.id=(entry->>'id')::uuid AND d.kind IN ('select','multiselect')
  )) ELSE input END
$$;
UPDATE issue_history SET old_value=pg_temp.choice_history(old_value),new_value=pg_temp.choice_history(new_value)
WHERE field='customFields' OR field LIKE 'customFields.%';

CREATE EXTENSION IF NOT EXISTS btree_gin;
DROP INDEX customfield_list;
CREATE INDEX customfield_list ON customfield_values USING gin(field_id,list_value) WHERE list_value IS NOT NULL;
