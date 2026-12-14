import {registerBackfill} from '../../core';

export const crmJournalBackfill='crm.journal_scope';

registerBackfill({
  name:crmJournalBackfill,
  touches:['crm_journal_scope'],
  locksIssues:true,
  async fill(client,after,size) {
    // Lock the record and its issue while copying. Their triggers keep the scope current
    // after either lock is released. Already projected rows carry a newer version.
    const {rows:[result]}=await client.query<{last:string|null;count:number}>(`
      WITH batch AS MATERIALIZED (
        SELECT r.id,r AS record FROM crm_records r
        WHERE r.id>coalesce($1::uuid,'00000000-0000-0000-0000-000000000000'::uuid)
        ORDER BY r.id LIMIT $2 FOR SHARE
      ), copied AS (
        INSERT INTO crm_journal_scope
        SELECT scope.* FROM batch b
        LEFT JOIN LATERAL (
          SELECT i AS issue FROM issues i WHERE i.id=coalesce((b.record).issue_id,(b.record).target_issue_id)
          FOR SHARE
        ) target ON true
        CROSS JOIN LATERAL crm_journal_project(b.record,target.issue) scope
        ON CONFLICT(id) DO NOTHING
      )
      SELECT (SELECT id FROM batch ORDER BY id DESC LIMIT 1) AS last,count(*)::int AS count FROM batch`,[after,size]);
    return {lastId:result!.last,count:result!.count};
  },
});
