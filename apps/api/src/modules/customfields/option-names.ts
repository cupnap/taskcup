// Option IDs belong to the field even when an issue stops matching their context.
export function currentOptionNames(predicate: string) {
  return `SELECT choices.field_id,option.id,option.name FROM (
    SELECT id AS field_id,options FROM customfield_definitions
    UNION ALL SELECT field_id,options FROM customfield_contexts
  ) choices CROSS JOIN LATERAL jsonb_to_recordset(choices.options) option(id text,name text)
  WHERE choices.field_id ${predicate}`;
}
