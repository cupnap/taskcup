import {backfillReady, registerBackfill} from '../../core';

export const checklistSummaryBackfill = 'issues.checklist_summary';
const legacyIssues = 'issues.legacy_issue_search';
const legacyComments = 'issues.legacy_comment_search';
export const legacySearchBackfills = [legacyIssues, legacyComments] as const;
const firstId = "'00000000-0000-0000-0000-000000000000'";
const mentionPath = `'strict $.** ? (@.type == "mention")'`;

registerBackfill({
  name: checklistSummaryBackfill,
  touches: ['issues'],
  async fill(client, after, size) {
    const {rows} = await client.query<{id: string}>(`
      (SELECT DISTINCT issue_id AS id FROM issue_checklist_items
       WHERE issue_id>=coalesce($1::uuid,${firstId}) AND issue_id IS DISTINCT FROM $1
       ORDER BY issue_id LIMIT $2)
      UNION
      (SELECT id FROM issues WHERE id>=coalesce($1::uuid,${firstId}) AND id IS DISTINCT FROM $1
        AND checklist_progress IS NOT NULL ORDER BY id LIMIT $2)
      ORDER BY id LIMIT $2`, [after, size]);
    if (rows.length)
      await client.query('SELECT refresh_issue_checklist_summary($1::uuid[])', [rows.map(({id}) => id)]);
    return {lastId: rows.at(-1)?.id ?? null, count: rows.length};
  },
});

function documentSource(source: 'issue'|'comment') {
  return source === 'issue'
    ? {name: legacyIssues, table: 'issues', column: 'description', document: 'description_doc', issueId: 'id'}
    : {name: legacyComments, table: 'issue_comments', column: 'body', document: 'body_doc', issueId: 'issue_id'};
}

function legacyProjection(alias: string, document: string) {
  return `${alias}.unchecked_mentions AND ${alias}.${document} IS NOT NULL
    AND jsonb_path_exists(${alias}.${document},${mentionPath})`;
}

export const legacySearchPending = (source: 'issue'|'comment') => !backfillReady(documentSource(source).name);

export function legacySafeSearchText(source: 'issue'|'comment') {
  const {column, document, issueId} = documentSource(source);
  const alias = source === 'issue' ? 'i' : 'c';
  return legacySearchPending(source)
    ? `(CASE WHEN ${legacyProjection(alias, document)}
        THEN issue_legacy_search_text(${alias}.${document},${alias}.${issueId}) ELSE ${alias}.${column} END)`
    : alias + '.' + column;
}

for (const source of ['issue','comment'] as const) {
  const {name, table, column, document, issueId} = documentSource(source);
  registerBackfill({
    name,
    touches: [table],
    async fill(client, after, size) {
      const {rows: [progress]} = await client.query<{last_id: string | null; count: number}>(`
        WITH batch AS MATERIALIZED (
          SELECT id FROM ${table} WHERE id>=coalesce($1::uuid,${firstId}) AND id IS DISTINCT FROM $1
          ORDER BY id LIMIT $2
        ), rewritten AS (
          UPDATE ${table} target SET ${column}=issue_legacy_search_text(target.${document},target.${issueId})
          FROM batch WHERE target.id=batch.id AND ${legacyProjection('target', document)}
        )
        SELECT (SELECT id FROM batch ORDER BY id DESC LIMIT 1) AS last_id,count(*)::int AS count FROM batch`, [after, size]);
      return {lastId: progress!.last_id, count: progress!.count};
    },
  });
}
