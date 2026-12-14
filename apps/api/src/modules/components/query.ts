import {idSchema} from '@taskcup/shared';
import {registerQueryField, type QueryFieldPredicate, type QueryValueRule} from '../query';

const operators = ['=', '!=', 'IN', 'NOT IN', 'IS EMPTY', 'IS NOT EMPTY'] as const;
const nameOrId = (value: string) => `(lower(c.name)=lower(${value}) OR c.id::text=lower(${value}))`;
const componentValue: QueryValueRule = {
  action: 'components.view',
  matches: (value, allowed) => `SELECT 1 FROM project_components c JOIN ${allowed} p ON p.id=c.project_id
    WHERE ${nameOrId(value)}`,
};
const memberships = 'FROM issue_components ic JOIN project_components c ON c.id=ic.component_id';
const linked = 'ic.issue_id=i.id';
const scope = (projects: QueryFieldPredicate['allowedProjects'], project: string) =>
  `${project} IN (SELECT id FROM (${projects('components.view')}) component_projects)`;

function componentSort(projects: QueryFieldPredicate['allowedProjects'], selected?: string) {
  return `LEFT JOIN (
    WITH names AS MATERIALIZED (
      SELECT c.id,lower(c.name) AS name FROM project_components c WHERE ${scope(projects, 'c.project_id')}
    )
    SELECT ic.issue_id,min(c.name) AS name FROM (
      SELECT issue_id,component_id FROM issue_components
      WHERE component_id=ANY(ARRAY(SELECT id FROM names)) OFFSET 0
    ) ic JOIN names c ON c.id=ic.component_id
    ${selected ? 'WHERE (ic.issue_id IN (' + selected + ')) IS TRUE' : ''}
    GROUP BY ic.issue_id
  ) component_sort ON component_sort.issue_id=i.id`;
}

function componentPredicate(context: QueryFieldPredicate) {
  const {operator, operands, actorId, allowedProjects, bind, checkValue, invalid, negated, seedCandidates, addOrderedJoin} = context;
  if (!operators.some(candidate => candidate === operator)) invalid('fieldOperator');

  const project = scope(allowedProjects, 'i.project_id');
  const exists = 'i.id IN (SELECT ic.issue_id FROM issue_components ic WHERE ic.component_id=ANY(ARRAY(' +
    'SELECT c.id FROM project_components c WHERE ' + scope(allowedProjects, 'c.project_id') +
    (context.projectIdSql ? ' AND c.project_id=' + context.projectIdSql : '') + ')))';
  const empty = (operator === '=' || operator === '!=') &&
    operands[0]?.token.kind === 'word' && !operands[0].args &&
    operands[0].token.text.toUpperCase() === 'EMPTY';
  if (operator === 'IS EMPTY' || operator === 'IS NOT EMPTY' || empty) {
    const populated = `(${project} AND ${exists})`;
    return operator === 'IS EMPTY' || operator === '=' ? 'NOT ' + populated : populated;
  }

  const selectors = operands.map(operand => {
    if (!operand.args) {
      checkValue(operand, componentValue);
      return nameOrId(bind(operand.token.text) + '::text');
    }
    if (operand.token.text.toLowerCase() !== 'componentsleadbyuser') invalid('unknownFunction', operand);
    if (operand.args.length > 1) invalid('functionAtMostOneUser', operand);
    if (operator !== 'IN' && operator !== 'NOT IN') invalid('setFunctionOperator', operand);
    const user = operand.args![0]?.text.trim();
    if (user === '') invalid('unknownValue', operand);
    if (user === undefined || idSchema.safeParse(user).success)
      return `c.lead_id=${bind(user ?? actorId)}::uuid`;
    const name = bind(user) + '::text';
    return `c.lead_id IN (SELECT u.id FROM users u WHERE lower(u.name)=lower(${name}))`;
  });
  const filter = selectors.join(' OR ');
  const negative = operator === '!=' || operator === 'NOT IN';
  const links = 'SELECT ic.issue_id FROM issue_components ic JOIN matches c ON c.id=ic.component_id WHERE ';
  const selected = links + 'c.matched';
  const matching = `WITH matches AS MATERIALIZED (
    SELECT c.id,(${filter}) IS TRUE AS matched FROM project_components c
    WHERE ${scope(allowedProjects, 'c.project_id')}
  ) ${negative ? links + 'NOT c.matched AND ic.issue_id NOT IN (' + selected + ')' : selected}`;
  if (!negative && addOrderedJoin?.('component', componentSort(allowedProjects, matching)))
    return 'component_sort.issue_id IS NOT NULL';
  if (!negative && seedCandidates && operands.length === 1 && operands[0]?.args) {
    seedCandidates(`SELECT DISTINCT hit.issue_id FROM (${matching}) hit`);
    return 'TRUE';
  }
  // A hashed membership test avoids an issue row lookup for every hit of a frequent component.
  const match = `(i.id IN (${matching})) IS TRUE`;
  if (negated) return `(CASE WHEN ${project} AND ${exists} THEN ${match} END)`;
  return match;
}

registerQueryField('component', {
  kind: 'string',
  expression: `(SELECT min(lower(c.name)) ${memberships} WHERE ${linked})`,
  sort: (projects, {addJoin, constraints}) => {
    if (!constraints('component').joined) addJoin(componentSort(projects));
    return 'component_sort.name';
  },
  column: {expression: projects => `CASE WHEN ${scope(projects, 'i.project_id')} THEN (
    SELECT array_agg(c.name ORDER BY lower(c.name),c.id) ${memberships} WHERE ${linked}
  ) END`},
  operators,
  functions: ['componentsLeadByUser()'],
  countPageMatches: true,
  heapPage: true,
  heapOrder: true,
  compactRows: true,
  predicate: componentPredicate,
  suggestions: projects => `SELECT c.id::text AS value,c.name AS label FROM project_components c
    WHERE ${scope(projects, 'c.project_id')}`,
});
