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
