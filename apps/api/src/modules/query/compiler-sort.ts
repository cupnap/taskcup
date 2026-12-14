import {invalid} from './errors';
import {bindQueryScope, type Field, type QueryFieldContext, type QueryFieldPredicate} from './fields';
import type {parseTql, Token} from './parser';

type NamedField = Field & {name: string};

export function compileSort({
  source, orderBy, projectKey, constantSortValues, sortFilters, orderedJoins, fieldContext,
  sortProjects, visiblePeer, fieldAt, collectPageColumns, actorJoin, fieldJoin, expression, countPageMatches,
}: {
  source: string;
  orderBy: ReturnType<typeof parseTql>['order'];
  projectKey?: string;
  constantSortValues: ReadonlyMap<string, string>;
  sortFilters: ReadonlyMap<string, string>;
  orderedJoins: ReadonlySet<string>;
  fieldContext: QueryFieldContext;
  sortProjects: QueryFieldPredicate['allowedProjects'];
  visiblePeer: QueryFieldPredicate['visiblePeer'];
  fieldAt: (token: Token, mode: 'sort') => NamedField;
  collectPageColumns: (field: NamedField) => void;
  actorJoin: (field: Field) => string | undefined;
  fieldJoin: (field: Field) => string | undefined;
  expression: (field: NamedField, anchored: boolean) => string;
  countPageMatches: boolean;
}) {
  const fixedSort = new Set(constantSortValues.values());
  const sortJoins = new Set<string>();
  const matchedJoins = new Set<string>();
  const matchedValues = {
    issueIds: 'sort_ids.ids',
    rows: (sql: string) => `SELECT value.* FROM query_sort_ids sort_ids
      CROSS JOIN LATERAL (${sql} OFFSET 0) value`,
  };
  const sort = orderBy.flatMap(({ field: token, direction, nulls }) => {
    const f = fieldAt(token, 'sort');
    collectPageColumns(f);
    const fixed = !f.quoted && constantSortValues.get(f.name);
    const join = actorJoin(f) ?? fieldJoin(f);
    if (join && !fixed) sortJoins.add(join);
    if (f.sort === false || (f.kind === 'search' && !f.sort)) invalid(source, token.offset, f.sortError ?? 'unsortable');
    if (f.sortJoin) sortJoins.add(f.sortJoin);
    countPageMatches ||= f.countPageMatches === true;
    if (f.nonNullSort) nulls = direction === 'asc' ? 'last' : 'first';
    const expressions = typeof f.sort === 'function'
      ? f.sort(sortProjects, {...fieldContext, visiblePeer, addJoin: join => sortJoins.add(join),
        addMatchJoin: join => matchedJoins.add(join), matchedValues,
        constraints: key => ({constant: constantSortValues.get(key), filter: sortFilters.get(key), joined: orderedJoins.has(key)})})
      : fixed || f.sort || expression(f, true);
    const parts = typeof expressions === 'string' || 'relation' in expressions || 'matched' in expressions
      ? [expressions] : expressions;
    return parts.map((part, index) => {
      const projectConstant = !!projectKey && (part === 'p.key' || part === projectKey ||
        !f.quoted && !f.sort && /^p\.[a-z_]+$/.test(f.expression));
      return {
        expression: projectKey && part === 'p.key' ? projectKey : part,
        direction, nulls, constant: projectConstant || typeof part === 'string' && fixedSort.has(part),
        arrayType: typeof f.arraySort === 'object' ? f.arraySort[index] : undefined,
        cursorType: f.sortBoundaryTypes?.[index],
      };
    });
  });
  if (!sort.length) sort.push({
    expression: 'i.created_at', direction: 'desc', nulls: 'last', constant: false, arrayType: undefined, cursorType: undefined,
  });
  const order = sort.map(({direction, nulls, cursorType}, i) => ({column: 'sort' + i, direction, nulls, cursorType}));
  return {sort, order, sortJoins, matchedJoins, countPageMatches};
}

export type CompiledSort = ReturnType<typeof compileSort>;
export type CustomSortScope = 'projects' | 'people' | 'wide';

export function probeCustomSortCandidates(projects: string, issueRows: string | undefined, predicates: string[],
  parameters: readonly unknown[]) {
  const maxLookups = 1024;
  const smallProjectSet = `SELECT coalesce(sum(last_number),0)<=${maxLookups}
    FROM issue_counters WHERE project_id=ANY(${projects})`;
  // A mandatory assignee or author restriction can leave only a handful of
  // matches even when the reader has access to a large project.
  const filtered = issueRows && predicates.length && `SELECT count(*)<=${maxLookups} FROM (
    SELECT 1 FROM (${issueRows}) i WHERE ${predicates.join(' AND ')} LIMIT ${maxLookups + 1}
  ) candidates`;
  const sql = `SELECT CASE WHEN (${smallProjectSet}) THEN 'projects'` +
    (filtered ? ` WHEN (${filtered}) THEN 'people'` : '') + " ELSE 'wide' END AS scope";
  const values: unknown[] = [];
  return {sql: bindQueryScope({sql, values: parameters}, value => '$' + values.push(value)), values};
}

const detailedColumns = [
  'i.id', 'i.project_id AS "projectId"', "p.key || '-' || i.number AS key", 'i.title', 'NULL::text AS highlight',
];

export function sortProjection({sort, matchedJoins}: Pick<CompiledSort, 'sort' | 'matchedJoins'>) {
  const directSort: string[] = [];
  const directNames: string[] = [];
  const matchedSort: string[] = [];
  const setSort: string[] = [];
  const sortRelations = new Map<string, string>();
  for (const [index, {expression}] of sort.entries()) {
    const alias = ' AS sort' + index;
    if (typeof expression === 'string') {
      directSort.push(expression + alias);
      directNames.push('sort' + index);
    } else if ('matched' in expression) {
      matchedSort.push(expression.matched + alias);
    } else {
      const relation = sortRelations.get(expression.relation) ?? 'sort_set_' + sortRelations.size;
      sortRelations.set(expression.relation, relation);
      setSort.push(relation + '.' + expression.column + alias);
    }
  }
  const afterMatching = matchedSort.length > 0;
  function matchedRows(detailed: boolean, ctes: string, pageRows: string) {
    const projection = detailed ? detailedColumns : ['i.id'];
    const output = detailed ? ['i.id','i."projectId"','i.key','i.title','i.highlight'] : ['i.id'];
    const input = ['i.type_id','i.project_id',...projection,...directSort];
    const sorted = [...output,...directNames.map(name => 'i.' + name),...matchedSort];
    const scope = (ctes ? ctes.trimEnd() + ', ' : 'WITH ') + 'query_sort_matches AS MATERIALIZED (SELECT ' + input.join(',') + pageRows +
      '), query_sort_ids AS MATERIALIZED (SELECT ARRAY(SELECT id FROM query_sort_matches) AS ids) ';
    // Keep the null-rejecting filter outside the full joins to prevent a
    // stale estimate from turning the batched lookups into a nested loop.
    const sql = 'SELECT matched.* FROM (SELECT ' + sorted.join(',') + ' FROM query_sort_matches i ' +
      [...matchedJoins].join(' ') + ' OFFSET 0) matched WHERE matched.id IS NOT NULL';
    return {scope, sql};
  }
  function setRows(ctes: string, source: string) {
    if (!setSort.length) return ctes + source;
    // Keep the full join behind a subquery boundary. PostgreSQL then uses a
    // hash or merge join even when stale statistics predict a single issue.
    const sets = [...sortRelations].map(([name, alias]) =>
      ' FULL JOIN ' + name + ' ' + alias + ' ON ' + alias + '.issue_id=selected.id').join('');
    return ctes + 'SELECT sorted.* FROM (SELECT selected.*,' + setSort.join(',') + ' FROM (' + source + ') selected' + sets +
      ' OFFSET 0) sorted WHERE sorted.id IS NOT NULL';
  }
  function readRows(projection: string[], ctes: string, pageRows: string, sortKeys = directSort) {
    const selected = [...projection, ...sortKeys].join(',');
    return setRows(ctes, 'SELECT ' + selected + pageRows);
  }
  function readSortedRows(detailed: boolean, ctes: string, pageRows: string) {
    if (!afterMatching) return readRows(detailed ? detailedColumns : ['i.id'], ctes, pageRows);
    const {scope, sql} = matchedRows(detailed, ctes, pageRows);
    return setRows(scope, sql);
  }
  function matchedPage(ctes: string, pageRows: string) {
    const {scope, sql} = matchedRows(false, ctes, pageRows);
    // The IDs already supply the exact count. Keep the sort projections in
    // the page query so long values only pass through the bounded top-N sort.
    return {
      sql: setRows('', sql), with: scope,
      expand: 'SELECT q.*,(SELECT cardinality(ids) FROM query_sort_ids) AS matched',
    };
  }
  return {directSort, setSort, readRows, readSortedRows, matchedPage, afterMatching};
}
