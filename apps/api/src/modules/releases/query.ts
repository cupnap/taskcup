import { registerQueryField, wholeTablePass, type QueryFieldPredicate, type QueryValueRule } from '../query';

type Operand = QueryFieldPredicate['operands'][number];
type Access = QueryFieldPredicate['allowedProjects'];
type VersionField = 'fixVersions' | 'affectedVersions';
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const comparisons = ['<', '<=', '>', '>='] as const;
const equality = ['=', '!=', 'IN', 'NOT IN'] as const;
const empty = ['IS EMPTY', 'IS NOT EMPTY'] as const;
const history = ['WAS', 'CHANGED'] as const;

export const versionOperators = [...equality, ...comparisons, ...empty, ...history] as const;

const idMatch = (value: string) => `v.id=${value}::uuid`;
const nameMatch = (value: string) => `lower(v.name)=lower(${value}::text)`;
const versionValueRule = (table: string, match: (value: string) => string): QueryValueRule => ({
  action: 'project.view',
  matches: (value, allowed) => `SELECT 1 FROM ${table} v JOIN ${allowed} p ON p.id=v.project_id WHERE ${match(value)}`,
});
const versionValues = (table: string) => ({
  table, id: versionValueRule(table, idMatch), name: versionValueRule(table, nameMatch),
});
const currentValues = versionValues('release_versions');
const historicalValues = versionValues('release_version_names');

const projectLiteral = (param: string) => `(p.key=upper(${param}::text) OR lower(p.name)=lower(${param}::text) OR p.id::text=lower(${param}::text))`;
const versionProject: QueryValueRule = {
  action: 'project.view',
  matches: (value, allowed) => `SELECT 1 FROM projects p JOIN ${allowed} allowed ON allowed.id=p.id WHERE ${projectLiteral(value)}`,
};
const functions = [
  {name: 'releasedVersions', released: true, single: false},
  {name: 'unreleasedVersions', released: false, single: false},
  {name: 'latestReleasedVersion', released: true, single: true},
  {name: 'earliestUnreleasedVersion', released: false, single: true},
];
const functionOperators = (single: boolean, custom: boolean): readonly QueryFieldPredicate['operator'][] =>
  single ? custom ? equality : ['=', '!='] : ['IN', 'NOT IN'];
export const versionFunctions = (custom = false) => [
  ...functions.map(({name, single}) => ({
    template: name + (single ? '("")' : '()'), operators: functionOperators(single, custom),
  })),
  {template: 'versionName("")', operators: [...equality, ...comparisons, 'WAS'] as const},
];

export function versionOperand(c: QueryFieldPredicate, operand: Operand, custom = false) {
  const past = c.operator === 'WAS' || c.operator === 'CHANGED';
  const explicitName = operand.args && operand.token.text.toLowerCase() === 'versionname';
  if (operand.args && !explicitName) {
    if (past) c.invalid('historyFunction', operand);
    const fn = functions.find(fn => fn.name.toLowerCase() === operand.token.text.toLowerCase()) ?? c.invalid('unknownFunction', operand);
    if (!functionOperators(fn.single, custom).includes(c.operator) || (fn.single ? operand.args.length !== 1 : operand.args.length > 1))
      c.invalid('fieldFunction', operand);
    const [project] = operand.args;
    if (project) c.checkValue({token: project}, versionProject);
    const projectFilter = project ? `AND ${projectLiteral(c.bind(project.text))}` : '';
    // An inactive version still supports direct name and ID lookup.
    const versions = `SELECT ${fn.single ? 'DISTINCT ON (v.project_id) ' : ''}v.id,v.project_id
      FROM release_versions v JOIN projects p ON p.id=v.project_id
      WHERE NOT v.archived AND v.released=${fn.released} ${projectFilter}`;
    return fn.single ? versions + ` ORDER BY v.project_id,v.position ${fn.released ? 'DESC' : 'ASC'},v.id` : versions;
  }

  if (explicitName && operand.args!.length !== 1) c.invalid('fieldFunction', operand);
  const token = explicitName ? operand.args![0]! : operand.token;
  const lookup = past ? historicalValues : currentValues;
  // Suggestions insert UUIDs. A version with a UUID-shaped name is reachable
  // by its own ID or an explicit versionName() operand.
  const byId = !explicitName && uuid.test(token.text);
  c.checkValue({token}, byId ? lookup.id : lookup.name);
  const matches = (byId ? idMatch : nameMatch)(c.bind(token.text));
  const cmp = comparisons.find(op => op === c.operator);
  if (cmp) return `SELECT x.id,x.project_id FROM release_versions v
    JOIN release_versions x ON x.project_id=v.project_id AND x.position ${cmp} v.position WHERE ${matches}`;
  return `SELECT v.id,v.project_id FROM ${lookup.table} v WHERE ${matches}`;
}

// Materialize project IDs once. An IN subquery can be flattened into a nested
// loop that recalculates permission schemes for every matched issue.
export const versionProjectAccess = (allowed: Access) =>
  `i.project_id=ANY(ARRAY(SELECT id FROM (${allowed('project.view')}) version_projects))`;

export function versionSuggestions(allowed: Access, restrict = 'TRUE') {
  return `SELECT v.id::text AS value,v.name AS label FROM release_versions v
    JOIN (${allowed('project.view')}) projects ON projects.id=v.project_id
    WHERE NOT v.archived AND (${restrict})`;
}

function memberRows(field: VersionField) {
  return `FROM release_issue_versions m WHERE m.field='${field}' AND ${wholeTablePass('m')}`;
}
const limitMembers = (issueIds?: string) => issueIds ? ' AND m.issue_id=ANY(' + issueIds + ')' : '';
function sortAlias(field: VersionField) {
  return 'version_sort_' + field;
}
function matchingMembers(field: VersionField, versions: string, issueIds?: string) {
  return `SELECT m.issue_id ${memberRows(field)} AND m.version_id=ANY(ARRAY(${versions}))${limitMembers(issueIds)}`;
}
function sortRows(field: VersionField, issueIds?: string, selected?: string, negative = false) {
  const restriction = selected && !negative
    ? ' AND (m.issue_id IN (' + matchingMembers(field, selected, issueIds) + ')) IS TRUE' : '';
  const matches = selected && negative ? ` HAVING NOT bool_or(v.id=ANY(ARRAY(${selected})))` : '';
  const projection = 'SELECT m.issue_id,array_agg(v.position ORDER BY v.position) AS positions';
  const group = ' GROUP BY m.issue_id' + matches;
  if (issueIds) return `${projection}
    FROM release_issue_versions m JOIN release_versions v ON v.id=m.version_id
    WHERE m.field='${field}'${limitMembers(issueIds)}${restriction}${group}`;
  // Read membership pages once, including when several versions share the
  // same heap blocks. The positions are a small catalogue for the set join.
  return `WITH version_positions AS MATERIALIZED (SELECT id,position FROM release_versions)
    ${projection}
    FROM (SELECT m.issue_id,m.version_id ${memberRows(field)}
      AND m.version_id=ANY(ARRAY(SELECT id FROM version_positions))${restriction} OFFSET 0) m
    JOIN version_positions v ON v.id=m.version_id${group}`;
}
function sortJoin(field: VersionField, rows = sortRows(field)) {
  const alias = sortAlias(field);
  return `LEFT JOIN (${rows}) ${alias} ON ${alias}.issue_id=i.id`;
}
function versionLabels(field: VersionField) {
  return `(SELECT string_agg(v.name,', ' ORDER BY v.position) FROM release_issue_versions m
    JOIN release_versions v ON v.id=m.version_id WHERE m.issue_id=i.id AND m.field='${field}')`;
}
function valueExists(field: VersionField) {
  return `(i.id IN (SELECT m.issue_id ${memberRows(field)})) IS TRUE`;
}
function emptyOperand(operand: Operand | undefined) {
  return operand?.token.kind === 'word' && !operand.args && operand.token.text.toUpperCase() === 'EMPTY';
}

function historyOperand(c: QueryFieldPredicate, operand?: Operand) {
  if (!operand || emptyOperand(operand)) return undefined;
  return versionOperand(c, operand);
}
function snapshot(field: VersionField, column: 'old_value' | 'new_value') {
  return `CASE WHEN h.field='${field}' AND jsonb_typeof(h.${column})='string'
    THEN (h.${column} #>> '{}')::jsonb ELSE '[]'::jsonb END`;
}
function historicalMatch(field: VersionField, column: 'old_value' | 'new_value', versions: string | undefined) {
  const value = snapshot(field, column);
  if (!versions) return `jsonb_array_length(${value})=0`;
  return `EXISTS (SELECT 1 FROM jsonb_array_elements(${value}) ver
    JOIN (${versions}) wanted ON wanted.id::text=ver->>'id' AND wanted.project_id=owner.project_id)`;
}
// One set of the field's matching history rows. A probe per visible issue
// followed whichever history index stale statistics made look smallest.
function historyRows(field: VersionField, ...conditions: string[]) {
  return `(i.id IN (SELECT h.issue_id FROM issue_history h JOIN issues owner ON owner.id=h.issue_id
    WHERE h.field='${field}'${conditions.map(cond => ' AND ' + cond).join('')})) IS TRUE`;
}

function queryVersion(field: VersionField, c: QueryFieldPredicate) {
  const {operator, operands} = c;
  if (!versionOperators.includes(operator as typeof versionOperators[number]) ||
      field !== 'fixVersions' && history.some(op => op === operator)) c.invalid('fieldOperator');
  const exists = valueExists(field);
  const allowed = versionProjectAccess(c.allowedProjects);
  const visible = (sql: string) => `(CASE WHEN ${allowed} THEN (${sql}) END)`;
  const isEmpty = emptyOperand(operands[0]);
  if (operator === 'IS EMPTY' || operator === 'IS NOT EMPTY' || (operator === '=' || operator === '!=') && isEmpty)
    return visible((operator === 'IS EMPTY' || operator === '=' ? 'NOT ' : '') + exists);

  if (operator === 'CHANGED') {
    const conditions = [];
    if (c.changedFrom) conditions.push(historicalMatch(field, 'old_value', historyOperand(c, c.changedFrom)));
    if (c.changedTo) conditions.push(historicalMatch(field, 'new_value', historyOperand(c, c.changedTo)));
    if (c.historyFilter) conditions.push(c.historyFilter);
    if (c.seedCandidates && !c.negated && !c.changedFrom && !c.changedTo) {
      c.seedCandidates(`SELECT DISTINCT h.issue_id FROM issue_history h WHERE h.field='${field}'` +
        conditions.map(condition => ' AND ' + condition).join(''), {batchIds: true});
      return allowed;
    }
    return visible(historyRows(field, ...conditions));
  }
  if (operator === 'WAS') {
    const wanted = historyOperand(c, operands[0]);
    const next = historicalMatch(field, 'new_value', wanted);
    const matching = c.historyByActor ? next : `(${historicalMatch(field, 'old_value', wanted)} OR ${next})`;
    const prior = historyRows(field, matching, ...(c.historyFilter ? [c.historyFilter] : []));
    if (c.historyFilter) return visible(prior);
    const current = wanted
      ? `(i.id IN (SELECT m.issue_id ${memberRows(field)} AND m.version_id IN (SELECT id FROM (${wanted}) wanted))) IS TRUE`
      : 'NOT ' + exists;
    return visible(current + ' OR ' + prior);
  }

  const ids = operands.map(operand => 'SELECT id FROM (' + versionOperand(c, operand) + ') wanted').join(' UNION ALL ');
  const negative = operator === '!=' || operator === 'NOT IN';
  if (c.countOnly && negative && c.seedCandidates) {
    // The complement contains issues with at least one version and none of
    // the excluded versions. Count that set without resolving sort positions.
    c.seedCandidates(`SELECT m.issue_id ${memberRows(field)}
      GROUP BY m.issue_id HAVING NOT bool_or(m.version_id=ANY(ARRAY(${ids})))`);
    return allowed;
  }
  if (!c.countOnly && c.addOrderedJoin) {
    const alias = sortAlias(field);
    const relation = c.withRelation(alias, () => sortRows(field, c.pageIssueIds, ids, negative));
    const join = 'JOIN ' + relation + ' ' + alias + ' ON ' + alias + '.issue_id=i.id';
    if (c.addOrderedJoin(field, join, 'SELECT issue_id FROM ' + relation)) return allowed;
  }
  const matching = matchingMembers(field, ids, c.pageIssueIds);
  if (!negative && c.seedCandidates) {
    c.seedCandidates('SELECT DISTINCT issue_id FROM (' + matching + ') version_hits', {batchIds: true});
    return allowed;
  }
  const used = `(i.id IN (${matching})) IS TRUE`;
  if (c.negated) return visible(`CASE WHEN ${exists} THEN ${negative ? 'NOT ' : ''}${used} END`);
  if (!negative) return `(${allowed} AND ${used})`;
  return visible(`(i.id IN (SELECT m.issue_id ${memberRows(field)}${limitMembers(c.pageIssueIds)}
    AND (m.issue_id NOT IN (${matching})) IS TRUE)) IS TRUE`);
}

for (const [field, names] of [
  ['fixVersions', ['fixVersion', 'fixVersions']],
  ['affectedVersions', ['affectedVersion', 'affectedVersions', 'affectsVersion', 'affectsVersions']],
] as const) {
  const labels = (allowed: Access) => `CASE WHEN ${versionProjectAccess(allowed)} THEN ${versionLabels(field)} END`;
  for (const name of names)
    registerQueryField(name, {
      kind: 'string', expression: 'i.id', arraySort: [null, 'integer[]'],
      sort: (allowed, {addJoin, constraints, pageIssueIds}) => {
        if (!constraints(field).joined) addJoin(sortJoin(field, sortRows(field, pageIssueIds)));
        return ['p.key', `CASE WHEN ${versionProjectAccess(allowed)} THEN ${sortAlias(field)}.positions END`];
      },
      countPageMatches: true,
      heapPage: true,
      heapOrder: true,
      compactRows: true,
      column: {expression: labels},
      completionFunctions: versionFunctions(),
      changedOperands: field === 'fixVersions',
      operators: field === 'fixVersions' ? versionOperators : [...equality, ...comparisons, ...empty],
      predicate: c => queryVersion(field, c),
      suggestions: allowed => versionSuggestions(allowed),
    });
}
