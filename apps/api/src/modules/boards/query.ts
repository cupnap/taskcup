import {compactIssueRows} from '../../core';
import {registerQueryField, wholeTablePass, type QueryFieldPredicate, type QueryValueRule} from '../query';
import {sprintHistoryProject} from './history-backfill';
import {retainedSprintMembership as retained} from './sprint-scope';

const operators = ['=', '!=', 'IN', 'NOT IN', 'IS EMPTY', 'IS NOT EMPTY'] as const;
const sprintSets = new Map([
  ['opensprints', ['active', 'planned']],
  ['futuresprints', ['planned']],
  ['closedsprints', ['completed']],
]);
const sprintValue = (value: string) => '(lower(s.name)=lower(' + value + '::text) OR s.id::text=lower(' + value + '::text))';
function readableSprint(projects: string, visible: string) {
  const project = sprintHistoryProject('h','s');
  return `s.deleted_at IS NULL AND (
    EXISTS (SELECT 1 FROM boards b WHERE b.id=s.board_id AND b.filter_id IS NULL
      AND s.project_id IN (SELECT id FROM ${projects})) OR
    EXISTS (SELECT 1 FROM board_sprint_history h JOIN ${visible} i ON i.id=h.issue_id AND i.project_id=${project}
      WHERE h.sprint_id=s.id AND ${retained} AND ${project} IN (SELECT id FROM ${projects}))
  )`;
}
const valueRule: QueryValueRule = {
  action: 'board.view',
  matches: (value, projects, visible) =>
    'SELECT 1 FROM board_sprints s WHERE ' + sprintValue(value) + ' AND ' + readableSprint(projects, visible()),
};
const sprintHistory = (issueIds?: string) => issueIds
  ? '(SELECT * FROM board_sprint_history WHERE issue_id=ANY(' + issueIds + ') OFFSET 0)' : 'board_sprint_history';
const membershipSource = (issueIds?: string) => 'FROM ' + sprintHistory(issueIds) + ' h JOIN board_sprints s ON s.id=h.sprint_id';
const membershipCondition = 's.deleted_at IS NULL AND ' + retained;
const memberships = (issueIds?: string) => membershipSource(issueIds) + ' WHERE ' + membershipCondition;
const latest = '(h.left_at IS NULL) DESC,h.entered_at DESC,h.id DESC';
const sprintName = (projects: QueryFieldPredicate['allowedProjects']) => `CASE
  WHEN i.project_id IN (SELECT id FROM (${projects('board.view')}) sprint_projects) THEN (
    SELECT s.name ${memberships()} AND h.issue_id=i.id AND ${sprintHistoryProject('h','s')}=i.project_id
    ORDER BY ${latest} LIMIT 1
  ) END`;

function sprintSort(projects: QueryFieldPredicate['allowedProjects'], catalogue: string, issueIds?: string) {
  const project = sprintHistoryProject('h','s');
  return `LEFT JOIN (
    SELECT DISTINCT ON (h.issue_id,${project}) h.issue_id,${project} AS project_id,s.name
    FROM ${sprintHistory(issueIds)} h JOIN ${catalogue} s ON s.id=h.sprint_id
    WHERE ${retained} AND ${project}=ANY(ARRAY(SELECT id FROM (${projects('board.view')}) sprint_projects))
    ORDER BY h.issue_id,${project},${latest}
  ) sprint_sort ON sprint_sort.issue_id=i.id AND sprint_sort.project_id=i.project_id`;
}

function predicate(c: QueryFieldPredicate) {
  const {operator, operands} = c;
  if (!operators.some((op) => op === operator)) c.invalid('fieldOperator');
  const projects = '(SELECT id FROM (' + c.allowedProjects('board.view', c.projectIdSql) + ') sprint_projects)';
  const project = sprintHistoryProject('h','s');
  const permitted = project + ' IN ' + projects;
  const visibleMemberships = memberships(c.pageIssueIds) + ' AND ' + permitted;
  // Match retained history in the issue's current project. A moved issue can
  // still have a completed membership in a previous project.
  const member = `((i.id,i.project_id) IN (SELECT h.issue_id,${project} ${visibleMemberships}))`;
  const value = operands[0];
  const empty = value?.token.kind === 'word' && !value.args && value.token.text.toUpperCase() === 'EMPTY';
  if (operator === 'IS EMPTY' || operator === 'IS NOT EMPTY' || empty && (operator === '=' || operator === '!=')) {
    const missing = operator === 'IS EMPTY' || operator === '=';
    const pass = c.pageIssueIds ? '' : ' AND ' + wholeTablePass('h');
    if (c.projectIdSql)
      return `((i.id IN (SELECT h.issue_id ${visibleMemberships} AND ${project}=${c.projectIdSql}${pass})) IS ${missing ? 'NOT ' : ''}TRUE)`;
    // Resolve the membership's current project once so PostgreSQL can hash
    // scalar issue IDs. Tuple NOT IN and correlated anti-joins misplan after imports.
    const current = c.withRelation('current_sprint_memberships', () => `
      SELECT h.issue_id ${membershipSource(c.pageIssueIds)}
      JOIN ${compactIssueRows()} peer ON peer.id=h.issue_id AND peer.project_id=${project}
      WHERE ${membershipCondition} AND ${project}=ANY(ARRAY${projects})${pass}`);
    return `((i.id IN (SELECT issue_id FROM ${current})) IS ${missing ? 'NOT ' : ''}TRUE)`;
  }

  const matches = operands.map((operand) => {
    if (!operand.args) {
      c.checkValue(operand, valueRule);
      return sprintValue(c.bind(operand.token.text));
    }
    const statuses = sprintSets.get(operand.token.text.toLowerCase()) ?? c.invalid('unknownFunction', operand);
    if (operand.args.length || (operator !== 'IN' && operator !== 'NOT IN')) c.invalid('setFunction', operand);
    return 's.status=ANY(' + c.bind(statuses) + '::text[])';
  });
  const negative = operator === '!=' || operator === 'NOT IN';
  const catalogueRows = `
    SELECT s.id,s.project_id,s.name,(${matches.join(' OR ')}) AS matched
    FROM board_sprints s WHERE s.deleted_at IS NULL`;
  const modes = 'WITH modes AS MATERIALIZED (' + catalogueRows + ') ';
  const projectScope = c.projectIdSql ? ' AND ' + project + '=' + c.projectIdSql : '';
  const history = sprintHistory(c.pageIssueIds);
  // Keep the sprint ID on the history index. A bulk join can scan every
  // retained membership in the project for a match to a single sprint.
  const selectedFrom = (catalogue: string) => `SELECT matching.issue_id,matching.project_id FROM ${catalogue} s
    CROSS JOIN LATERAL (
      SELECT h.issue_id,${project} AS project_id FROM ${history} h
      WHERE h.sprint_id=s.id AND ${retained} AND ${permitted}${projectScope} OFFSET 0
    ) matching WHERE s.matched`;
  const selected = selectedFrom('modes');
  if (!negative && !c.countOnly && c.addOrderedJoin) {
    // Test membership with the sprint index. A different retained sprint can
    // still provide the sort value, so look up history for the selected issues.
    const catalogue = c.withRelation('sprint_ordered_catalogue', () => catalogueRows);
    const candidates = c.withRelation('sprint_ordered_candidates', () => selectedFrom(catalogue));
    const selectedIds = 'ARRAY(SELECT DISTINCT issue_id FROM ' + candidates + ')';
    const dense = c.projectIdSql && !c.pageIssueIds && c.withRelation('sprint_ordered_density', () => `
      SELECT count(*) * (current_setting('block_size')::int / 8) >= pg_relation_size('board_sprint_history') AS dense
      FROM ${candidates}`);
    const fullHistory = dense ? `(SELECT * FROM ${sprintHistory(selectedIds)} sought WHERE NOT (SELECT dense FROM ${dense})
      UNION ALL SELECT * FROM board_sprint_history WHERE (SELECT dense FROM ${dense})
        AND issue_id>='00000000-0000-0000-0000-000000000000'::uuid)` : sprintHistory(selectedIds);
    const relation = c.withRelation('sprint_ordered_matches', () => `
      SELECT DISTINCT ON (h.issue_id,${project}) h.issue_id,${project} AS project_id,s.name
      FROM ${fullHistory} h JOIN ${catalogue} s ON s.id=h.sprint_id
      WHERE ${retained} AND ${project} IN ${projects}${projectScope}
        AND (h.issue_id,${project}) IN (SELECT issue_id,project_id FROM ${candidates})
      ORDER BY h.issue_id,${project},${latest}`);
    const join = 'JOIN ' + relation + ' sprint_sort ON sprint_sort.issue_id=i.id AND sprint_sort.project_id=i.project_id';
    if (c.addOrderedJoin('sprint', join, 'SELECT DISTINCT issue_id FROM ' + relation)) return 'TRUE';
  }
  if (!negative && c.seedCandidates && c.projectIdSql) {
    c.seedCandidates(modes + 'SELECT DISTINCT issue_id FROM (' + selected + ') matching_sprint_issues',
      {batchIds: true});
    return 'TRUE';
  }
  const filtered = negative ? `SELECT h.issue_id,${project} FROM ${history} h
    JOIN modes s ON s.id=h.sprint_id WHERE ${retained} AND ${permitted}${projectScope}
    GROUP BY h.issue_id,${project} HAVING NOT bool_or(s.matched)` : selected;
  const matched = `((i.id,i.project_id) IN (${modes}${filtered}))`;
  if (c.negated) return '(CASE WHEN ' + member + ' THEN ' + matched + ' END)';
  return '(' + matched + ' IS TRUE)';
}

registerQueryField('sprint', {
  kind: 'string',
  expression: 'i.board_sprint_id',
  sort: (projects, {addJoin, constraints, pageIssueIds, withRelation}) => {
    if (!constraints('sprint').joined) {
      const catalogue = withRelation('sprint_sort_catalogue', () =>
        'SELECT id,project_id,name FROM board_sprints WHERE deleted_at IS NULL');
      addJoin(sprintSort(projects, catalogue, pageIssueIds));
    }
    return 'sprint_sort.name';
  },
  column: {expression: sprintName},
  operators,
  predicate,
  countPageMatches: true,
  compactRows: true,
  heapPage: true,
  suggestions: (projects) => `SELECT s.id::text AS value,s.name AS label FROM board_sprints s
    WHERE ${readableSprint(`(${projects('board.view')}) sprint_projects`, 'visible')}`,
});
