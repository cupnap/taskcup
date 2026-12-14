import { registerBackfill } from '../../core/backfills';

export const devopsEvidenceBackfill = 'devops.issue_evidence';
export const jiraIssueIdsBackfill = 'devops.jira_issue_ids';
type Portion = {lastId:string|null;count:number};

registerBackfill({
  name:devopsEvidenceBackfill,
  touches:['devops_records','devops_issue_evidence'],
  async fill(client,after,size) {
    // The existing record and link triggers serialize with this row lock and
    // apply the corresponding evidence deltas inside the same transaction.
    const {rows:[result]} = await client.query<Portion>(`
      WITH page AS MATERIALIZED (
        SELECT id FROM devops_records
        WHERE NOT evidence_projected AND ($1::uuid IS NULL OR id>$1)
        ORDER BY id LIMIT $2 FOR NO KEY UPDATE
      ), projected AS (
        UPDATE devops_records d SET evidence_projected=true FROM page p WHERE d.id=p.id
      )
      SELECT (SELECT id FROM page ORDER BY id DESC LIMIT 1) AS "lastId",count(*)::int AS count FROM page
    `,[after,size]);
    return result!;
  },
});

export const jiraIssueIdsPortionSql = `
  WITH page AS MATERIALIZED (
    SELECT id FROM issues WHERE $1::uuid IS NULL OR id>$1 ORDER BY id LIMIT $2 FOR KEY SHARE
  ), assigned AS (
    INSERT INTO devops_jira_issue_ids(issue_id)
    SELECT id FROM page ORDER BY id ON CONFLICT (issue_id) DO NOTHING
  )
  SELECT (SELECT id FROM page ORDER BY id DESC LIMIT 1) AS "lastId",count(*)::int AS count FROM page
`;

registerBackfill({
  name:jiraIssueIdsBackfill,
  touches:['devops_jira_issue_ids'],
  locksIssues:true,
  async fill(client,after,size) {
    // Let the unique index check each page row instead of anti-joining the entire projection.
    const {rows:[result]} = await client.query<Portion>(jiraIssueIdsPortionSql,[after,size]);
    return result!;
  },
});
