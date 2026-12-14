import {catalogueSortTables, parentKeyJoin, queryFieldAt, type QueryFieldCatalog} from './fields';
import type {CompiledSort} from './compiler-sort';
import {uniformSecurityLevelSort, type SecurityLevelSubset} from './security-level';
import {mandatoryProject, requiredPredicatesIn, type QueryCompilationScope} from './compiler-scope';
import type {Expression, parseTql} from './parser';

// Each partition fixes the leading columns of an issue index that ends in id.
const statusOrder = {
  join: 'JOIN issue_statuses v ON v.project_id=p.id JOIN issue_types t ON t.project_id=p.id',
  columns: ',t.id AS type_id',
  field: 'i.status_id',
  predicate: 'i.status_id=page_partition.value_id AND i.type_id=page_partition.type_id',
};
const catalogueOrders = new Map([
  ['r.position', {
    join: 'CROSS JOIN issue_priorities v', columns: '', sort: 'v.position', field: 'i.priority_id',
    predicate: 'i.priority_id=page_partition.value_id',
  }],
  ['t.position', {
    join: 'JOIN issue_types v ON v.project_id=p.id', columns: '', sort: 'v.position', field: 'i.type_id',
    predicate: 'i.type_id=page_partition.value_id',
  }],
  ['s.position', {...statusOrder, sort: 'v.position'}],
  ['s.category', {...statusOrder, sort: 'v.category'}],
]);

export const issuesPerSortPartition = 1024;

export function fixedLevelPage(subset: SecurityLevelSubset, from: string, rows: string, sort: string[], parameters: number) {
  return {
    ranks: uniformSecurityLevelSort(subset),
    with: from,
    pageSql: 'SELECT ' + ['i.id', '$' + (parameters + 1) + '::bigint AS sort0', ...sort.slice(1)].join(',') + rows,
  };
}

export function smallProjectPage(
  key: string, from: string, rows: string, matches: string, batchedMatches: (ctes: string, rows: string) => {
    sql: string; with: string; expand: string;
  },
) {
  const range = ' AND i.number BETWEEN 1 AND ' + issuesPerSortPartition;
  return {key, page: batchedMatches(from, rows + range), countSql: from + 'SELECT count(*)::int AS count' + matches + range};
}

// Materialize the matched IDs once so LIMIT and the total use the same set.
export function countedMatchPage(ctes:string, matchedIds:string) {
  return {
    sql: 'SELECT * FROM query_page_matches',
    with: ctes.trimEnd() + ', query_page_matches AS MATERIALIZED (' + matchedIds + ') ',
    expand: 'SELECT q.*,(SELECT count(*)::int FROM query_page_matches) AS matched',
  };
}

type Scope = QueryCompilationScope;
type Predicate = Extract<Expression, {kind: 'predicate'}>;
type MatchRows = (extraJoins?: ReadonlySet<string>, issueRows?: string, predicate?: string,
  joinSources?: ReadonlyMap<string, string>) => string;

export function indexedPagePlan({
  scope, anchoredId, projectTarget, selectedProjects, sort, countPartition, ast, catalog, neverMatches,
  keyCandidates, seed, textHits, sortJoins, setSort, directSort, matchRows, rows, from,
}: {
  scope: Scope;
  anchoredId?: string;
  projectTarget?: string;
  selectedProjects?: string;
  sort: CompiledSort['sort'];
  countPartition?: {node: Predicate; column: string; sql: string};
  ast: ReturnType<typeof parseTql>;
  catalog: QueryFieldCatalog;
  neverMatches: boolean;
  keyCandidates?: string;
  seed?: {sql: string; batchIds?: boolean};
  textHits: readonly unknown[];
  sortJoins: ReadonlySet<string>;
  setSort: readonly string[];
  directSort: readonly string[];
  matchRows: MatchRows;
  rows: string;
  from: string;
}) {
  // A single named project is the only partition. The visible rows still
  // carry every permission check, which then runs only for rows that exist.
  const anchoredPartition = anchoredId && projectTarget === 'id=' + anchoredId;
  const partitions = scope.projectSql && (
    selectedProjects ? 'SELECT id FROM ' + selectedProjects
      : anchoredPartition ? 'SELECT ' + anchoredId + ' AS id'
      : 'SELECT id FROM (' + scope.projectSql + ') readable_projects' + (projectTarget ? ' WHERE ' + projectTarget : '')
  );
  const orderedColumn = sort[0];
  const catalogueOrder = sort.length === 1 && typeof orderedColumn?.expression === 'string'
    ? catalogueOrders.get(orderedColumn.expression) : undefined;
  const projectOrder = sort.length === 1 && typeof orderedColumn?.expression === 'string' &&
    /^p\.[a-z_]+$/.test(orderedColumn.expression) ? orderedColumn.expression : undefined;
  const catalogueFilter = countPartition && countPartition.column === catalogueOrder?.field
    ? ' WHERE v.id IN (SELECT id FROM (' + countPartition.sql + ') chosen)' : '';
  function needsCandidateScan(node?: Expression, negated = false): boolean {
    if (!node) return false;
    if (node.kind === 'not') return needsCandidateScan(node.child, !negated);
    if (node.kind !== 'predicate') return node.children.some(child => needsCandidateScan(child, negated));
    const field = queryFieldAt(catalog, node.field.text, node.field.kind === 'string');
    if (field?.name === 'project') return false;
    if (catalogueFilter && countPartition?.node === node) return false;
    return negated || field?.expression !== orderedColumn?.expression ||
      !['=', '<', '<=', '>', '>=', 'IN'].includes(node.operator);
  }
  // The live issue indexes start with project_id. A page from each readable
  // project can stream in index order before the outer keyset merges them.
  const indexOrder = !neverMatches && partitions && !keyCandidates && !seed && !textHits.length && sort.length === 1 && orderedColumn &&
    !needsCandidateScan(ast.where) &&
    (catalogueOrder || projectOrder || !sortJoins.size && (orderedColumn.constant || orderedColumn.expression === 'i.number' ||
      orderedColumn.expression === 'i.created_at'));
  const partitionWhere = ' AND i.project_id=page_partition.id';
  // Only a project or a positive predicate can narrow the issue rows. A filter
  // made only of exclusions reads every visible issue: the readable project list
  // then adds a permission pass and a project index range to one heap read.
  function narrows(node: Expression, negated = false): boolean {
    if (node.kind === 'not') return narrows(node.child, !negated);
    if (node.kind === 'predicate') {
      const field = queryFieldAt(catalog, node.field.text, node.field.kind === 'string');
      return field?.name === 'project' && !field.quoted || !negated && !['!=', 'NOT IN', '!~', 'IS EMPTY'].includes(node.operator);
    }
    return (node.kind === 'or') !== negated
      ? node.children.every(child => narrows(child, negated)) : node.children.some(child => narrows(child, negated));
  }
  const projectAnchor = anchoredPartition ? mandatoryProject(catalog, ast.where) : undefined;
  const excludesLabels = (node: Predicate) => {
    const field = queryFieldAt(catalog, node.field.text, node.field.kind === 'string');
    return !field?.quoted && field?.name === 'labels' && (node.operator === '!=' || node.operator === 'NOT IN');
  };
  function onlyLabelExclusions(node: Expression): boolean {
    if (node.kind === 'and') return node.children.every(onlyLabelExclusions);
    if (node.kind !== 'predicate') return false;
    if (excludesLabels(node)) return true;
    const field = queryFieldAt(catalog, node.field.text, node.field.kind === 'string');
    if (field?.quoted) return false;
    if (field?.name === 'labels') return node.operator === 'IS NOT EMPTY';
    const project = node.values[0];
    return !!projectAnchor && field?.name === 'project' && node.operator === '=' &&
      !project?.args && project?.token.kind === 'word' && project.token.text === projectAnchor;
  }
  // An exclusion cannot use the GIN membership seek. Filter labels before
  // resolving permissions, including when a project limits the heap range.
  const labelComplement = !!ast.where && onlyLabelExclusions(ast.where) && requiredPredicatesIn(ast.where).some(excludesLabels);
  const wholeScan = !!partitions && !!ast.where && !projectTarget && !keyCandidates && !seed && !textHits.length &&
    (labelComplement || !narrows(ast.where));
  const heapLabelExclusion = labelComplement && (wholeScan || !!projectAnchor) && !sortJoins.size && !setSort.length;
  const projectWhere = partitions && !projectTarget && !keyCandidates && !seed && !wholeScan
    ? ' AND i.project_id=ANY(ARRAY(' + partitions + '))' : '';
  // The full catalogue indexes include the partition keys before the ID.
  // Preserve visibility without advertising a weaker live-only ID index whose
  // stale selectivity would make it look cheap to scan for every partition.
  const catalogueSource = catalogueOrder && scope.forProject?.('page_partition.id', true);
  const orderedPage = indexOrder ? {
    sql: catalogueOrder
      ? 'SELECT i.id,page_partition.sort_value AS sort0' +
        matchRows(undefined, catalogueSource ? ' FROM (' + catalogueSource + ') i' : undefined) +
        partitionWhere + ' AND ' + catalogueOrder.predicate
      : 'SELECT i.id,' + (projectOrder ? 'page_partition.sort_value AS sort0' : directSort.join(',')) + rows + partitionWhere,
    with: from,
    partitions: catalogueOrder
      ? {
          sql: `SELECT p.id,v.id AS value_id,${catalogueOrder.sort} AS sort_value${catalogueOrder.columns}
            FROM (${partitions}) p ${catalogueOrder.join}${catalogueFilter}`,
          constantSortColumns: ['sort0'],
        }
      : {
          sql: projectOrder
            ? 'SELECT p.id,' + projectOrder + ' AS sort_value FROM (' + partitions + ') r JOIN projects p USING(id)'
            : partitions,
          constantSortColumns: orderedColumn.constant || projectOrder ? ['sort0'] : undefined,
        },
    tupleCursor: !orderedColumn.constant && !projectOrder,
    physicalNulls: orderedColumn.expression === 'i.created_at' ?
      {sort0: orderedColumn.direction === 'asc' ? 'first' as const : 'last' as const} : undefined,
  } : undefined;
  // Compute visibility and sort values once. Each project/number partition
  return {orderedPage, catalogueOrder, partitions, wholeScan, heapLabelExclusion, projectWhere};
}

export function groupedPagePlan({
  parentsByIds, countOnly, sort, sortJoins, joins, seed, setSort, neverMatches, heapLabelExclusion, partitions,
  keyCandidates, orderedPage, orderedFields, order, projectKeys, directSort, pageSourceRows, where,
  pageRows, projectWhere, pageFrom, projectRows, matchRows, readRows,
}: {
  parentsByIds: Scope['byIssueIds'];
  countOnly: boolean;
  sort: CompiledSort['sort'];
  sortJoins: ReadonlySet<string>;
  joins: ReadonlySet<string>;
  seed?: {batchIds?: boolean};
  setSort: readonly string[];
  neverMatches: boolean;
  heapLabelExclusion: boolean;
  partitions?: string;
  keyCandidates?: string;
  orderedPage: ReturnType<typeof indexedPagePlan>['orderedPage'];
  orderedFields: ReadonlySet<ReturnType<typeof queryFieldAt>>;
  order: CompiledSort['order'];
  projectKeys?: string;
  directSort: string[];
  pageSourceRows: string;
  where: string;
  pageRows: string;
  projectWhere: string;
  pageFrom: string;
  projectRows?: {selection?: string; visibility: NonNullable<Scope['forProject']>;
    predicate: string; preferFullIndex?: boolean; visibleInProjects?: Scope['forProjects']};
  matchRows: MatchRows;
  readRows: (projection: string[], ctes: string, rows: string, sortKeys: string[]) => string;
}) {
  // Compute visibility and sort values once. Each project/number partition
  // contains at most 1024 issues, including after moves and hard deletes.
  const groupedParentSort = parentsByIds && !countOnly && sort.length > 1 &&
    sortJoins.has(parentKeyJoin) && !joins.has(parentKeyJoin) &&
    (!!seed?.batchIds || sortJoins.size > 1 || setSort.length > 0);
  const groupedOrder = !neverMatches && !heapLabelExclusion && partitions && !keyCandidates && !orderedPage &&
    (!sortJoins.has(parentKeyJoin) || groupedParentSort) &&
    [...orderedFields].every(field => field?.arraySort !== true);
  const pageColumns = ['id', ...order.map(({column}) => column)];
  const arrayTypes = new Map(sort.flatMap(({arrayType}, index) => arrayType ? [['sort' + index, arrayType] as const] : []));
  // Version order starts with the project key. Resolve it once per readable
  // project so stale estimates cannot drive a project lookup per issue.
  const groupedSort = projectKeys ? directSort.map(key => key.startsWith('p.key AS ')
    ? `((SELECT keys FROM ${projectKeys})->>i.project_id::text)${key.slice('p.key'.length)}` : key) : directSort;
  const groupedCatalogues: string[] = [];
  const groupedJoins = new Map<string, string>();
  if (groupedOrder && sort.length > 1) {
    // Keep the catalogue scan separate from the issue scan. With stale issue
    // estimates and sequential scans discouraged, an ordinary join can
    // choose one catalogue index lookup for every matching issue.
    for (const join of sortJoins) {
      const table = catalogueSortTables.get(join);
      if (!table) continue;
      const name = 'query_sort_' + table;
      groupedCatalogues.push(name + ' AS MATERIALIZED (SELECT * FROM ' + table + ')');
      groupedJoins.set(join, join.replace(table, name));
    }
  }
  function partitionRows() {
    const projection = ['i.id','i.project_id','i.number'];
    const catalogueSort = groupedJoins.size > 0 && groupedJoins.size === sortJoins.size;
    const projects = catalogueSort ? partitions : !sortJoins.size ? projectRows?.selection : undefined;
    if (projectRows && projects && !joins.size && !seed && !setSort.length) {
      // Scan the requested projects together when the query names the whole
      // set. The scope still checks each issue's project and security level.
      if (catalogueSort && projectRows.selection && projectRows.visibleInProjects) {
        const visible = projectRows.visibleInProjects('ARRAY(' + projects + ')');
        const rows = matchRows(sortJoins, ' FROM (' + visible + ') i', where, groupedJoins);
        return readRows(projection, '', rows, groupedSort);
      }
      // Seek each ID in the required project set before applying row predicates.
      // A stale estimate for the ID array can otherwise drive a full index scan.
      const visible = projectRows.visibility('selected_project.id', catalogueSort || projectRows.preferFullIndex);
      // The catalogue partitions already enforce their project list. A second
      // constraint on the same scan key can select a wider bitmap index.
      const predicate = catalogueSort ? projectRows.predicate : where;
      const rows = matchRows(sortJoins, ' FROM (' + visible + ') i', predicate, groupedJoins);
      return `SELECT matched.* FROM (SELECT DISTINCT selected.id
        FROM (${projects}) selected(id)) selected_project
        CROSS JOIN LATERAL (${readRows(projection,'',rows,groupedSort)} OFFSET 0) matched`;
    }
    if (!groupedParentSort) {
      const groupedRows = groupedJoins.size ? matchRows(sortJoins, pageSourceRows, where, groupedJoins) : pageRows;
      return readRows(projection, '', groupedRows + projectWhere, groupedSort);
    }
    // Resolve only the parents of the matches. This lookup runs outside the
    // membership joins so stale estimates cannot drive a nested loop between
    // the parent keys and another field's set of issue IDs.
    const parentKey = (key: string) => key.startsWith('parent.key AS ');
    const otherJoins = new Set([...sortJoins].filter(join => join !== parentKeyJoin));
    const otherRows = matchRows(otherJoins, pageSourceRows, where, groupedJoins) + projectWhere;
    const matches = readRows([...projection, 'i.parent_id'], '', otherRows, groupedSort.filter(key => !parentKey(key)));
    const ids = 'ARRAY(SELECT DISTINCT parent_id FROM query_parent_sort_matches WHERE parent_id IS NOT NULL)';
    const parents = `SELECT peer.id,p.key || '-' || peer.number AS key
      FROM (${parentsByIds!(ids)}) peer JOIN projects p ON p.id=peer.project_id`;
    return `WITH query_parent_sort_matches AS MATERIALIZED (${matches})
      SELECT sorted.* FROM (
        SELECT selected.*,${groupedSort.filter(parentKey).join(',')}
        FROM query_parent_sort_matches selected FULL JOIN (${parents}) parent ON parent.id=selected.parent_id
        OFFSET 0
      ) sorted WHERE sorted.id IS NOT NULL`;
  }
  const sortPartitions = groupedOrder ? {
    sql: 'SELECT ' + pageColumns.map(column => 'issue.' + column +
      (arrayTypes.has(column) ? '::' + arrayTypes.get(column) + ' AS ' + column : '')).join(',') +
      ' FROM unnest(' + pageColumns.map(column => 'page_partition.' + column).join(',') +
      ') issue(' + pageColumns.join(',') + ')',
    with: groupedCatalogues.length ? pageFrom.trimEnd() + ', ' + groupedCatalogues.join(', ') + ' ' : pageFrom,
    partitions: {sql: `SELECT project_id,number/${issuesPerSortPartition} AS bucket,
        ${pageColumns.map(column => 'array_agg(' + column + (arrayTypes.has(column) ? '::text' : '') + ') AS ' + column).join(',')}
      FROM (${partitionRows()}) issue_matches
      GROUP BY project_id, number/${issuesPerSortPartition}`},
  } : undefined;
  return {sortPartitions, groupedParentSort};
}
