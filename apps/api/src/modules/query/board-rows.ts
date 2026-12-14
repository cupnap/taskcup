import type { compileTql } from './compiler';
import { bindQueryScope } from './fields';
import { bindQueryLocale } from './errors';
import { issueDocumentHits, issueDocumentMatch } from './fulltext';
import { preferBitmapScans, restoreScanOptions } from './search-page';
import type { PoolClient } from 'pg';

type Plan = ReturnType<typeof compileTql>;
type BindValue = (value:unknown) => string;
type BoardIssueScope = {sql:string;values:readonly unknown[];documentIssueSql?:string};
type BoardCandidateScope = BoardIssueScope & {byIssueIds?: (ids: string, projectId?: string) => string};

export function projectBoardIssueRows(scope: Pick<BoardIssueScope,'sql'> & {forProject?: (id: string) => string},
  project: string | null, ids: string | undefined) {
  const projectScope = project && scope.forProject?.(project);
  const predicates = [!projectScope && project && 'project_id='+project, ids && 'id=ANY('+ids+')'].filter(Boolean);
  return 'SELECT * FROM (' + (projectScope || scope.sql) + ') v WHERE ' + (predicates.join(' AND ') || 'true');
}

export function boardTextCandidateIds(client: PoolClient, plans: Plan[], visible: BoardCandidateScope, guest: boolean) {
  const text = plans.find(plan => plan.requiredIssueText)?.requiredIssueText;
  if (!text || guest && text.field !== 'summary') return;
  const readable = visible.byIssueIds?.('ARRAY[hit.id]','hit.project_id') ??
    `SELECT * FROM (${visible.sql}) issue WHERE issue.id=hit.id`;
  return bindQueryLocale(async () => {
    // The title/document match is mandatory. Limit this index probe so a frequent term
    // can still use the board's normal rank stream. The reader rechecks all grants and filters.
    const limit = 500;
    const textParam = '$' + (visible.values.length + 1);
    await client.query(preferBitmapScans);
    const {rows} = await client.query<{id:string}>(`SELECT hit.id
    FROM (${issueDocumentHits(textParam)} OFFSET 0) document
    JOIN LATERAL (SELECT id,project_id FROM issues WHERE id=document.id LIMIT 1) hit ON true
    JOIN LATERAL (SELECT id FROM (${readable}) i WHERE ${issueDocumentMatch(text.field,textParam,guest)} LIMIT 1) allowed ON true
    LIMIT ${limit + 1}`, [...visible.values, text.value]);
    await client.query(restoreScanOptions);
    if (rows.length <= limit) return rows.map(({id}) => id);
  });
}

export function boardCandidateProjects(projectId:string|null, visible:BoardIssueScope & {projectSql?:string}, plans:Plan[], bind:BindValue) {
  const candidates = projectId ? {sql: 'SELECT $1::uuid AS id', values: [projectId]}
    : visible.projectSql ? {sql: visible.projectSql, values: visible.values}
      : {sql: 'SELECT id FROM projects', values: []};
  return plans.length
    ? plans.map(plan => '(' + bindQueryScope(plan.selectProjects(candidates), bind) + ')').join(' INTERSECT ')
    : bindQueryScope(candidates, bind);
}

export function boardScopeForIds(scope: BoardIssueScope, ids: string | readonly string[], visible: (ids: string, compact: boolean) => string) {
  const values = typeof ids === 'string' ? scope.values : [...scope.values, ids];
  const inputIds = typeof ids === 'string' ? ids : '$' + values.length + '::uuid[]';
  return {
    sql: visible(inputIds,false),
    values,
    documentIssueSql: scope.documentIssueSql && visible(inputIds,true),
  };
}

export function boardRowsForCandidateIds(scope: BoardCandidateScope, ids: string) {
  const projectRows = scope.byIssueIds?.('selected.ids','selected.project_id');
  if (!projectRows) return;
  return {sql:`SELECT candidate.* FROM (
    SELECT project_id,array_agg(id) AS ids FROM issues WHERE id=ANY(${ids}) GROUP BY project_id
  ) selected CROSS JOIN LATERAL (${projectRows} OFFSET 0) candidate`};
}

// With compact set, a caller that reads only the compact columns gets the narrow rows when the filter allows them.
export function renderBoardRows(input: BoardIssueScope, plans: Plan[], bind: BindValue, compact: boolean) {
  const select = (plan: Plan, projection: string) => bindQueryScope({
    sql: compact && plan.selectCompactMatches ? plan.selectCompactMatches(projection) : plan.selectMatches(projection),
    values: plan.values,
  }, bind);
  if (!plans.length) return bindQueryScope(compact && input.documentIssueSql
    ? {sql: input.documentIssueSql, values: input.values} : input, bind);
  if (plans.length === 1) return select(plans[0]!, 'i.*');

  const matches = plans.map(plan => '(' + select(plan, 'i.id') + ')').join(' INTERSECT ');
  return `WITH matched AS MATERIALIZED (${matches})
    SELECT i.* FROM matched JOIN LATERAL (
      SELECT * FROM (${bindQueryScope(input, bind)}) v WHERE v.id=matched.id LIMIT 1
    ) i ON true`;
}
