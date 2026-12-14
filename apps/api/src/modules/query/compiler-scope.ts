import {backfillReady} from '../../core/backfill-readiness';
import {commentRestrictionSet,commentSearchBackfill} from '../../core/comment-audience';
import type {IssueMatchingScan} from '../../core/issue-visibility-sql';
import {liveRestrictedComments,restrictedCommentIssueIds} from './comment-search';
import {issueKeySchema, projectKeySchema, type Action} from '@taskcup/shared';
import {bindQueryScope, queryFieldAt, type Field, type QueryFieldCatalog, type QueryFieldPredicate, type QueryIssuePermissions, type QueryProjectScope, type QueryScope} from './fields';
import type {Expression, Operand} from './parser';

export type QueryCompilationScope = QueryScope & {
  projectSql?: string;
  documentIssueSql?: string;
  indexedIssueSql?: string;
  byIssueIds?: (ids: string, projectId?: string, pointLookups?: boolean) => string;
  documentByIssueIds?: QueryCompilationScope['byIssueIds'];
  documentProjectCandidates?: (projectId: string, ids: string) => string;
  forProject?: (projectId: string, preferFullIndex?: boolean, scan?: {permissionProjects: string; predicate: string}) => string;
  forProjects?: (ids: string) => string;
  rowsMatching?: (predicate: string) => string;
  forMatchingRows?: (predicate: string, projectId?: string, scan?: IssueMatchingScan) => string;
};

export type BatchProjectScan = {projects: string; orderBy: string};

export const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

export function requiredPredicatesIn(node?: Expression): Extract<Expression, {kind:'predicate'}>[] {
  if (node?.kind === 'and') return node.children.flatMap(requiredPredicatesIn);
  return node?.kind === 'predicate' ? [node] : [];
}

export function appendTqlCondition(source: string, orderOffset: number) {
  const where = source.slice(0, orderOffset).trim();
  const order = source.slice(orderOffset);
  return (condition: string) => (where ? '(' + where + ') AND ' : '') + condition + (order ? ' ' + order : '');
}

export function boundedMatchSelector(scope: QueryCompilationScope, canRescope: boolean,
  scopedRows: (sql: string) => string,
  batch: {idsSql: string; rows: (predicate: string, candidateRelation?: string, scan?: BatchProjectScan) => string} | undefined,
  from: string, matches: string,
  rowPredicate?: string, labelProbe?: {labels: string; projects?: string}, exactKeys = false,
) {
  function read(projection: string, predicate: string, projectId?: string,
    options?: {issueIds?: string; scanOrder?: string; indexedRows?: string; permissionProjects?: string; sourceProbe?: boolean}) {
    const {issueIds, scanOrder, indexedRows, permissionProjects, sourceProbe} = options ?? {};
    const rowMatch = [rowPredicate, predicate].filter(Boolean).map(part => '(' + part + ')').join(' AND ');
    // Keep the index conditions in the outer query, too. The inner guard can
    // skip grant lookups when the calendar window or a row filter fails.
    const scan = permissionProjects ? {permissionProjects, predicate: rowMatch} : undefined;
    const bounded = indexedRows ?? (canRescope && (issueIds ? scope.byIssueIds?.(issueIds, projectId)
      : (scan ? undefined : scope.forMatchingRows?.(rowMatch,
        projectId, {includeArchived: sourceProbe && (!!projectId || !!labelProbe), orderBy: scanOrder}))
        ?? (projectId ? scope.forProject?.(projectId, undefined, scan) : undefined)));
    const project = projectId ? ' AND i.project_id=' + projectId : '';
    const ids = issueIds && !bounded ? ' AND i.id=ANY(' + issueIds + ')' : '';
    const source = bounded ? scopedRows(bounded) : batch?.rows('(' + predicate + ')' + project + ids) ?? from;
    return source + 'SELECT ' + projection + matches +
      ' AND (' + predicate + ')' + project + ids;
  }
  const labelRows = canRescope && labelProbe && scope.forMatchingRows && ((predicate: string, permissionProjects?: string) => {
    const readBranch = (branch: string) => scope.forMatchingRows!(
      '(' + branch + ') AND (' + predicate + ')', undefined, {includeArchived: true, permissionProjects});
    const labels = readBranch(labelProbe.labels);
    if (!labelProbe.projects) return labels;
    // Let each disjunct seek its own index. Excluding the label hits in
    // the project branch keeps one row per issue without a full distinct.
    const projects = readBranch(labelProbe.projects + ' AND ' + labelProbe.labels + ' IS NOT TRUE');
    return '(' + labels + ') UNION ALL (' + projects + ')';
  });
  return {
    selectBoundedMatches: (projection: string, predicate: string, projectId?: string, issueIds?: string, scanOrder?: string) =>
      read(projection, predicate, projectId, {issueIds, scanOrder}),
    // Let an ordered LIMIT stop inside the project visibility scan, including
    // when a date range contains many rows with an identical timestamp.
    selectOrderedProjectMatches: (projection: string, predicate: string, projectId: string, permissionProjects: string) =>
      read(projection, predicate, projectId, {permissionProjects}),
    selectSourceProbe: (projection: string, predicate: string, projectId?: string, scanOrder?: string) =>
      read(projection, predicate, projectId, {scanOrder, sourceProbe: true}),
    selectIndexedSourceProbe: exactKeys || labelRows
      ? (projection: string, predicate: string, permissionProjects?: string) => read(projection, predicate, undefined,
        {indexedRows: labelRows ? labelRows(predicate, permissionProjects) : undefined})
      : undefined,
    matchBatchIdsSql: batch?.idsSql,
    selectBatchMatches: batch && ((projection: string, predicate: string, candidateRelation: string, scan?: BatchProjectScan) =>
      batch.rows(predicate, candidateRelation, scan) + 'SELECT ' + projection + matches + ' AND (' + predicate + ')'),
    anyVisibleRows: (predicate: string, orderBy?: string, projectId?: string) => {
      const project = projectId ? ' AND i.project_id=' + projectId : '';
      if (orderBy) {
        const source = projectId && scope.forProject?.(projectId) || scope.sql;
        // Keep LIMIT on the ordered, authorized scan so the planner can stop at its first row.
        return `(SELECT i.id FROM (${source}) i WHERE (${predicate})${project} ORDER BY ${orderBy} LIMIT 1) IS NOT NULL`;
      }
      const source = scope.forMatchingRows?.(predicate, projectId) ?? scope.sql;
      return `EXISTS (SELECT FROM (${source}) i WHERE (${predicate})${project})`;
    },
  };
}

export function intersectBoundedBatch(scope: QueryCompilationScope,
  scoped: (sql: string, byIds: NonNullable<QueryCompilationScope['byIssueIds']>) => string, predicate: string,
  candidateRelation?: string, scan?: BatchProjectScan,
) {
  const rows = scope.forMatchingRows?.(predicate, undefined, scan &&
    {includeArchived: true, orderBy: scan.orderBy, partitionProjects: scan.projects}) ?? scope.sql;
  const seeds = candidateRelation ? 'SELECT issue_id AS id FROM ' + candidateRelation
    : undefined;
  return scoped(rows, ids => `SELECT matched.* FROM (
    SELECT i AS issue, i.id AS visible_id, seeds.id AS seed_id
    FROM visible i FULL JOIN (${seeds ?? 'SELECT DISTINCT id FROM unnest(' + ids + ') supplied(id)'}) seeds ON seeds.id=i.id
    OFFSET 0
  ) hits CROSS JOIN LATERAL (SELECT (hits.issue).*) matched
  WHERE hits.visible_id IS NOT NULL AND hits.seed_id IS NOT NULL`);
}

export function exactIssueKeys(keys: string[], bind: (value: unknown) => string) {
  const projects = bind(keys.map(key => key.split('-')[0])) + '::text[]';
  const numbers = bind(keys.map(key => Number(key.split('-')[1]))) + '::int[]';
  return `SELECT coalesce(current.id,alias.issue_id) AS id
      FROM unnest(${projects},${numbers}) wanted(project_key,number)
      JOIN project_keys project ON project.key=wanted.project_key
      LEFT JOIN issues current ON current.project_id=project.project_id AND current.number=wanted.number
      LEFT JOIN issue_ops_key_aliases alias ON alias.project_id=project.project_id AND alias.number=wanted.number
      WHERE current.id IS NOT NULL OR alias.issue_id IS NOT NULL`;
}

export function scopedKeyRows(candidates: string | false | undefined, ids: string | false | undefined,
  project: string | undefined, byIds?: QueryCompilationScope['byIssueIds']) {
  if (!candidates || !ids) return '';
  // Resolve the finite key set through primary-key lookups before applying
  // visibility. Stale lifecycle statistics can favor scanning an issue index
  // for every key when the visibility filter sits inside the lookup.
  const rows = byIds ? byIds(ids,project,true) : `SELECT issue.* FROM ${candidates} candidate
    CROSS JOIN LATERAL (SELECT * FROM visible WHERE id=candidate.id LIMIT 1) issue`;
  return ', query_key_rows AS NOT MATERIALIZED (' + rows + ')';
}

export function matchingIssueRows(joins: ReadonlySet<string>, where: string, keyCandidates?: string,
  seed?: {sql: string; batchIds?: boolean}) {
  // Keep the batched lookup independent of the caller's project and order so
  // an unrelated issue index cannot drive the candidate scan.
  const sourceRows = keyCandidates
    ? ' FROM query_key_rows i'
    : !seed ? ' FROM visible i'
    : seed.batchIds ? ' FROM query_batched_issues i'
    : ` FROM (${seed.sql}) hits JOIN LATERAL (
        SELECT * FROM visible WHERE id=hits.issue_id LIMIT 1
      ) i ON true`;
  // PostgreSQL can omit the project lookup when only issue columns are used.
  const matchRows = (extraJoins: ReadonlySet<string> = new Set(), issueRows = sourceRows, predicate = where,
    joinSources: ReadonlyMap<string, string> = new Map()) =>
    issueRows + ' LEFT JOIN projects p ON p.id=i.project_id ' +
      [...new Set([...joins, ...extraJoins])].map(join => joinSources.get(join) ?? join).join(' ') + ' WHERE ' + predicate;
  return {sourceRows, matchRows};
}

export function selectMatchingProjects(
  projects: ReturnType<QueryProjectScope>, withTypes: boolean, whereExpression: Expression | undefined,
  catalog: QueryFieldCatalog, projectScope: QueryProjectScope | undefined,
  predicate: (node: Extract<Expression, {kind: 'predicate'}>, positive: boolean,
    bind: (value: unknown) => string, required?: boolean, projectNames?: () => string) => string,
) {
  const values = [...projects.values];
  const bind = (value: unknown) => '$' + values.push(value);
  const nameScope = projectScope?.('issue.view');
  let nameSql: string | undefined;
  const names = () => {
    if (!nameScope) throw Error('Project names require an issue visibility scope');
    return nameSql ??= bindQueryScope({sql: nameScope.idsSql ?? nameScope.sql, values: nameScope.values}, bind);
  };
  // Keep project predicates and treat other predicates as potentially satisfiable,
  // including under negation. Empty projects can receive future matching issues.
  function restriction(node: Expression, positive: boolean): string {
    if (node.kind === 'not') return restriction(node.child, !positive);
    if (node.kind === 'predicate') {
      const definition = queryFieldAt(catalog,node.field.text,node.field.kind === 'string');
      if (definition?.quoted) return 'TRUE';
      const field = definition?.name;
      if (node.values.some(({args}) => args)) return 'TRUE';
      if (field === 'project') {
        if (!nameScope && node.values.some(({token}) => !uuid.test(token.text) &&
          (token.kind !== 'word' || !projectKeySchema.safeParse(token.text).success))) return 'TRUE';
        const sql = predicate(node, positive, bind, false, names);
        return positive ? sql : 'NOT (' + sql + ')';
      }
      if (withTypes && field === 'type' && !['WAS', 'CHANGED'].includes(node.operator)) {
        const sql = predicate(node, positive, bind);
        return positive ? sql : 'NOT (' + sql + ')';
      }
      if ((field === 'key' || field === 'issue') && positive && (node.operator === '=' || node.operator === 'IN')) {
        const keys = node.values.map(({token}) => issueKeySchema.safeParse(token.text));
        if (keys.every(key => key.success))
          return 'p.id IN (SELECT project_id FROM issues WHERE id=ANY(ARRAY(' +
            exactIssueKeys(keys.map(key => key.data), bind) + ')))';
      }
      return 'TRUE';
    }
    const conjunction = (node.kind === 'and') === positive;
    return '(' + node.children.map(child => restriction(child, positive)).join(conjunction ? ' AND ' : ' OR ') + ')';
  }
  const where = whereExpression ? restriction(whereExpression, true) : 'TRUE';
  const columns = withTypes ? 'p.id,t.id AS type_id' : 'p.id';
  const types = withTypes ? ' JOIN issue_types t ON t.project_id=p.id AND t.available CROSS JOIN LATERAL (SELECT t.id AS type_id) i' : '';
  return { sql: 'SELECT ' + columns + ' FROM (' + (projects.idsSql ?? projects.sql) +
    ') allowed JOIN projects p USING(id)' + types + ' WHERE ' + where, values };
}

export function scopedIssueRows(
  scope: QueryCompilationScope, sql: string, otherCtes: string, candidateScope: string,
  seed: {sql: string; batchIds?: boolean} | undefined, batchIds: string | false | undefined,
  requiredProjectId: string | undefined, byIds?: QueryCompilationScope['byIssueIds'], compact = false,
) {
  const withScope = 'WITH visible AS NOT MATERIALIZED (' + sql + ')' + otherCtes + candidateScope;
  if (compact && byIds && seed?.batchIds) {
    // When the compact heap is dense relative to the candidates, one bitmap
    // range reads fewer index blocks than a separate seek for each ID.
    const candidates = `, query_candidate_keys AS MATERIALIZED (
        SELECT ids,first,last,CASE WHEN ids IS NULL THEN false
          ELSE cardinality(ids)::bigint * (current_setting('block_size')::int / 8)
            >= pg_relation_size('query_document_issue_rows') END AS dense
        FROM (SELECT array_agg(issue_id) AS ids,min(issue_id::text COLLATE "C")::uuid AS first,
          max(issue_id::text COLLATE "C")::uuid AS last FROM (${seed.sql}) hits) keys
      )`;
    const dense = '(SELECT dense FROM query_candidate_keys)';
    const bound = (column: string) => '(SELECT ' + column + ' FROM query_candidate_keys)';
    const ids = bound('ids') + '::uuid[]';
    const denseRows = requiredProjectId && scope.documentProjectCandidates
      ? scope.documentProjectCandidates(requiredProjectId, ids)
        : `SELECT * FROM visible WHERE id BETWEEN ${bound('first')} AND ${bound('last')}
          AND id IN (SELECT unnest(ids) FROM query_candidate_keys)`;
    return withScope + candidates + `, query_batched_issues AS NOT MATERIALIZED (
        SELECT * FROM (${byIds(ids, requiredProjectId)}) sought WHERE ${ids} IS NOT NULL AND NOT ${dense}
        UNION ALL SELECT * FROM (${denseRows}) bulk WHERE ${dense}
      ) `;
  }
  const batch = batchIds ? ', query_batched_issues AS NOT MATERIALIZED (' +
    (byIds?.(batchIds, requiredProjectId) ?? 'SELECT * FROM visible WHERE id=ANY(' + batchIds + ') OFFSET 0') + ')' : '';
  return withScope + batch + ' ';
}

export function mandatoryProject(catalog: QueryFieldCatalog, node?: Expression): string | undefined {
  if (node?.kind === 'and') return node.children.map(child => mandatoryProject(catalog, child)).find(key => key !== undefined);
  if (node?.kind !== 'predicate' || node.operator !== '=') return undefined;
  const field = queryFieldAt(catalog, node.field.text, node.field.kind === 'string');
  const value = node.values[0];
  if (field?.name === 'project' && !field.quoted && value?.token.kind === 'word' && !value.args && !emptyOperand(value) &&
      projectKeySchema.safeParse(value.token.text).success) return value.token.text;
}

export function hasProjectFilter(catalog: QueryFieldCatalog, node: Expression): boolean {
  if (node.kind === 'predicate') return queryFieldAt(catalog,node.field.text,node.field.kind === 'string')?.name === 'project';
  if (node.kind === 'not') return hasProjectFilter(catalog,node.child);
  return node.children.some(child => hasProjectFilter(catalog,child));
}

export function emptyOperand(value: Operand | undefined) {
  return value?.token.kind === 'word' && !value.args && value.token.text.toUpperCase() === 'EMPTY';
}

type Predicate = Extract<Expression, {kind: 'predicate'}>;

export function requiredKeyFilter(
  catalog: QueryFieldCatalog, historicalKeys: boolean, node?: Expression,
): {node: Predicate; keys: string[]} | undefined {
  if (node?.kind === 'and') {
    return node.children.map(child => requiredKeyFilter(catalog, historicalKeys, child)).reduce<ReturnType<typeof requiredKeyFilter>>((smallest, next) =>
      next && (!smallest || next.keys.length < smallest.keys.length) ? next : smallest, undefined);
  }
  if (historicalKeys || node?.kind !== 'predicate' || (node.operator !== '=' && node.operator !== 'IN')) return;
  const field = queryFieldAt(catalog, node.field.text, node.field.kind === 'string');
  if (!field || field.quoted || (field.name !== 'key' && field.name !== 'issue')) return;
  const keys: string[] = [];
  for (const {token, args} of node.values) {
    const key = issueKeySchema.safeParse(token.text);
    if (args || !key.success) return;
    keys.push(key.data);
  }
  return {node, keys};
}

export function compilePermissionScopes(
  projectScope: QueryProjectScope | undefined, issuePermissions: QueryIssuePermissions,
  anchoredId: string | undefined, unreadablePeers: QueryCompilationScope | undefined, bindValue: (value: unknown) => string,
) {
  const projectScopes = new Map<string, {name: string; sql: string}>();
  const projectedProjects = (action: Action, columns: '*' | 'id', projectId?: string) => {
    if (!projectScope) return 'SELECT DISTINCT project_id AS id FROM visible' +
      (projectId ? ' WHERE project_id=' + projectId : '');
    const key = projectId ? action + ':' + projectId : action;
    let entry = projectScopes.get(key);
    if (!entry) {
      const {sql, idsSql, values} = projectScope(action);
      const grants = bindQueryScope({sql: idsSql ?? sql, values}, bindValue);
      entry = {
        name: 'query_projects_' + projectScopes.size,
        sql: projectId ? 'SELECT * FROM (' + grants + ') scoped_project_grants WHERE id=' + projectId : grants,
      };
      projectScopes.set(key, entry);
    }
    return 'SELECT ' + columns + ' FROM ' + entry.name;
  };
  const allowedProjects: QueryFieldPredicate['allowedProjects'] = (action, projectId) => projectedProjects(action, '*', projectId);
  let projectNames: string | undefined;
  const projectNameScope = () => {
    if (projectNames !== undefined) return projectNames;
    const scope = projectScope?.('issue.view');
    projectNames = scope
      ? bindQueryScope({sql: scope.idsSql ?? scope.sql, values: scope.values}, bindValue)
      : projectedProjects('issue.view', 'id');
    return projectNames;
  };
  const visiblePeer: QueryFieldPredicate['visiblePeer'] = id =>
    '(' + id + ' IN (SELECT id FROM ' + (unreadablePeers ? 'related_issue_exclusions' : 'related_visible') + ')) IS ' +
      (unreadablePeers ? 'NOT ' : '') + 'TRUE';
  const grantScopes = new Map<Action, {name: string; sql: string}>();
  const participantScopes: {name: string; sql: string}[] = [];
  const lookups: {name: string; sql: string}[] = [];
  function lookup(sql: string) {
    const name = 'query_lookup_' + lookups.length;
    lookups.push({name, sql});
    return name;
  }
  function readableParticipants(memberships: string) {
    const name = 'query_participants_' + participantScopes.length;
    const plan = issuePermissions.readableParticipants(memberships, anchoredId ? {name, projectId:anchoredId} : undefined);
    if (plan.sql) participantScopes.push({name, sql:plan.sql});
    return plan.match;
  }
  function issueReadGrants(action: Action) {
    let scope = grantScopes.get(action);
    if (!scope) {
      scope = {name: 'issue_read_grants_' + grantScopes.size, sql: bindQueryScope(issuePermissions.readGrantScope(action), bindValue)};
      grantScopes.set(action, scope);
    }
    return scope.name;
  }

  function ctes() {
    return [...projectScopes.values(), ...grantScopes.values(), ...participantScopes, ...lookups]
      .map(({name, sql}) => ', ' + name + ' AS MATERIALIZED (' + sql + ')').join('');
  }
  return {projectedProjects, allowedProjects, projectNameScope, visiblePeer, lookup, readableParticipants, issueReadGrants, ctes};
}

export const projectIdForKey = (key: string) => '(SELECT project_id FROM project_keys WHERE key=' + key + ')';

export function projectIdsForLiterals(literals: readonly string[], bind: (value:unknown)=>string) {
  const ids = literals.filter(value => uuid.test(value));
  const keys = literals.filter(value => !uuid.test(value));
  const selections: string[] = [];
  if (keys.length) selections.push('SELECT project_id FROM project_keys WHERE key=ANY(' + bind(keys) + '::text[])');
  if (ids.length) selections.push('SELECT unnest(' + bind(ids) + '::uuid[])');
  return selections.join(' UNION ALL ');
}

export function namedProjects(value: string, allowed: string) {
  const readable = `JOIN LATERAL (
    SELECT id FROM (${allowed}) authorized WHERE authorized.id=named.id LIMIT 1
  ) permitted ON true`;
  // Resolve the key before checking its grant. Only fall back to namesakes
  // when that key is missing or unreadable.
  return `WITH exact_key AS MATERIALIZED (
    SELECT named.id FROM projects named ${readable}
    WHERE named.id=${projectIdForKey(`upper(${value}::text)`)}
  )
  SELECT id FROM exact_key UNION ALL
  SELECT named.id FROM projects named ${readable}
  WHERE lower(named.name)=lower(${value}::text) AND NOT EXISTS (SELECT FROM exact_key)`;
}

// An admitted row has the original scalar whenever the predicate cannot be true on a masked NULL.
export function requiresOrderedValue(node: Expression, field: Field, definitionAt: (token: Operand['token']) => Field | undefined, positive = true): boolean {
  if (node.kind === 'not') return requiresOrderedValue(node.child,field,definitionAt,!positive);
  if (node.kind === 'predicate') {
    if (definitionAt(node.field) !== field) return false;
    if (node.operator === 'IS EMPTY' || node.operator === 'IS NOT EMPTY') return (node.operator === 'IS NOT EMPTY') === positive;
    return ['=','!=','<','<=','>','>='].includes(node.operator) && !node.values.some(emptyOperand);
  }
  const required = (child: Expression) => requiresOrderedValue(child,field,definitionAt,positive);
  return (node.kind === 'and') === positive ? node.children.some(required) : node.children.every(required);
}

export function emptyField(field: Field, value: string, bind: (value: unknown) => string,
  actorId: string, withRelation: QueryFieldPredicate['withRelation']) {
  if (field.kind === 'labels') return 'cardinality(' + field.expression + ')=0';
  if (field.kind === 'search') {
    if (field.search === 'comment') {
      const live = backfillReady(commentSearchBackfill) ? undefined :
        withRelation('query_live_restricted_comments', () => liveRestrictedComments);
      const projects = live ? 'SELECT DISTINCT project_id FROM ' + live : undefined;
      const audience = withRelation('query_comment_audience', () =>
        `SELECT * FROM ${commentRestrictionSet(bind(actorId),projects)}`);
      return `(i.id IN (
        SELECT c.issue_id FROM issue_comments c WHERE c.visibility_kind='public'
        UNION ALL
        ${restrictedCommentIssueIds(audience,live)}
      )) IS NOT TRUE`;
    }
    if (field.search === 'text') return 'FALSE';
    return 'coalesce(' + field.expression + ",'')=''";
  }
  return (field.id ?? value) + ' IS NULL';
}

export const categories = new Map([
  ['todo', 'todo'],
  ['to do', 'todo'],
  ['к выполнению', 'todo'],
  ['in_progress', 'in_progress'],
  ['in progress', 'in_progress'],
  ['в работе', 'in_progress'],
  ['done', 'done'],
  ['готово', 'done'],
]);
export const commonPageColumns = new Map<string, readonly string[]>([
  ['project', ['project_id']], ['rank', ['number']], ['key', ['number']], ['issue', ['number']],
  ['created', ['created_at']], ['status', ['status_id']], ['statusCategory', ['status_id']],
]);
