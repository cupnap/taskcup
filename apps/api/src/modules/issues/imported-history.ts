import type {Transaction} from '../../core';

// Callers supply rows with stable source identities, checked issue visibility and original dates.
export async function mergeImportedHistory(tx:Transaction,source:string,values:unknown[]) {
  await tx.client.query(`INSERT INTO issue_history AS h(id,issue_id,field,actor_id,external_author,created_at,
    old_value,new_value,reference_project_id,writer_xid,webhook_writer) SELECT imported.*,NULL::xid8,NULL::xid8 FROM (${source}) imported
    ON CONFLICT(id) DO UPDATE SET field=excluded.field,actor_id=excluded.actor_id,external_author=excluded.external_author,
      created_at=excluded.created_at,old_value=excluded.old_value,new_value=excluded.new_value,reference_project_id=excluded.reference_project_id
    WHERE h.issue_id=excluded.issue_id AND (h.field,h.actor_id,h.external_author,h.created_at,h.old_value,h.new_value,h.reference_project_id)
      IS DISTINCT FROM (excluded.field,excluded.actor_id,excluded.external_author,excluded.created_at,excluded.old_value,excluded.new_value,excluded.reference_project_id)`,values);
}

export async function withdrawImportedHistory(tx:Transaction,source:string,values:unknown[]) {
  await tx.client.query(`DELETE FROM issue_history h USING (${source}) removed WHERE h.id=removed.history_id`,values);
}

const entryOf=(column:string)=>`CASE WHEN pg_input_is_valid(${column}#>>'{}','jsonb') THEN (${column}#>>'{}')::jsonb->0 END`;
const valueOf=(column:string)=>`nullif(${entryOf(column)}->'value','null'::jsonb)`;
const blanked=(column:string,value:string)=>`CASE WHEN EXISTS(SELECT FROM given g WHERE g.issue_id=e.issue_id AND g.field=e.field AND g.value=${value})
  THEN to_jsonb(jsonb_build_array(${entryOf(column)}-'value'-'displayValue'-'textProjection'||'{"value":null}')::text) ELSE ${column} END`;

// Takes the values a source gave a custom field out of the history of the edits made here. The caller selects issue_id, field_id
// and the last value from the source. An edit that replaces a value no earlier edit wrote shows one more value from the source.
export async function blankSourceValues(tx:Transaction,source:string,values:unknown[]) {
  await tx.client.query(`WITH entries AS MATERIALIZED (
      SELECT h.id,h.issue_id,h.field,source.value AS last,${valueOf('h.old_value')} AS before,${valueOf('h.new_value')} AS after,
        lag(${valueOf('h.new_value')}) OVER (PARTITION BY h.issue_id,h.field ORDER BY h.created_at,h.id) AS written
      FROM (${source}) source JOIN issue_history h ON h.issue_id=source.issue_id AND h.field='customFields.'||source.field_id
    ), given AS MATERIALIZED (
      SELECT issue_id,field,last AS value FROM entries UNION SELECT issue_id,field,before FROM entries WHERE before IS DISTINCT FROM written
    ) UPDATE issue_history h SET old_value=${blanked('h.old_value','e.before')},new_value=${blanked('h.new_value','e.after')}
    FROM entries e WHERE h.id=e.id AND EXISTS(SELECT FROM given g WHERE g.issue_id=e.issue_id AND g.field=e.field AND g.value IN (e.before,e.after))`,values);
}
