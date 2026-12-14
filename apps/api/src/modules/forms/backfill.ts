import {compactIssueRowsBackfill,registerBackfill} from '../../core';

export const compactFormCountsBackfill='forms.compact_counts';

registerBackfill({
  name:compactFormCountsBackfill,
  requires:compactIssueRowsBackfill,
  touches:['query_document_issue_rows'],
  locksIssues:true,
  async fill(client,after,size) {
    const {rows:[result]}=await client.query<{lastId:string|null;count:number}>(`
      WITH batch AS MATERIALIZED (
        SELECT id,form_count,open_form_count,submitted_form_count,locked_form_count FROM issues
        WHERE id>coalesce($1::uuid,'00000000-0000-0000-0000-000000000000') ORDER BY id LIMIT $2 FOR SHARE
      ), copied AS (
        UPDATE query_document_issue_rows r SET form_count=b.form_count,open_form_count=b.open_form_count,
          submitted_form_count=b.submitted_form_count,locked_form_count=b.locked_form_count
        FROM batch b WHERE r.id=b.id AND
          (r.form_count,r.open_form_count,r.submitted_form_count,r.locked_form_count)
          IS DISTINCT FROM (b.form_count,b.open_form_count,b.submitted_form_count,b.locked_form_count)
      )
      SELECT (SELECT id FROM batch ORDER BY id DESC LIMIT 1) AS "lastId",count(*)::int AS count FROM batch
    `,[after,size]);
    return result!;
  },
});
