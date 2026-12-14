import {registerQueryField, type QueryFieldPredicate, type QueryValueRule} from '../query';

type Allowed = QueryFieldPredicate['allowedProjects'];
const operators = ['=', '!=', 'IN', 'NOT IN', 'IS EMPTY', 'IS NOT EMPTY'] as const;
const scoped = (allowed: Allowed, alias = 'g') =>
  `(${alias}.project_id IN (SELECT id FROM (${allowed('goals.view')}) goal_projects)
    AND ${alias}.project_id IN (SELECT id FROM (${allowed('project.view')}) readable_projects))`;
const issueScope = (allowed: Allowed) => scoped(allowed, 'i');
const memberships = 'FROM goal_issue_links l JOIN project_goals g ON g.id=l.goal_id';
const named = (value: string) => `(lower(g.name)=lower(${value}) OR g.id::text=lower(${value}))`;
const goalExists: QueryValueRule = {
  action: 'goals.view',
  additionalProjectActions: ['project.view'],
  matches: (value, allowed) => `SELECT 1 FROM project_goals g JOIN ${allowed} p ON p.id=g.project_id WHERE ${named(value)}`,
};

function orderGoals(allowed: Allowed, condition?: string, negative = false) {
  const flag = condition ? ',(' + condition + ') AS matched' : '';
  const selected = condition ? ' HAVING ' + (negative ? 'NOT ' : '') + 'bool_or(g.matched)' : '';
  return `LEFT JOIN (
    WITH names AS MATERIALIZED (SELECT g.id,lower(g.name) AS name${flag} FROM project_goals g WHERE ${scoped(allowed)})
    SELECT l.issue_id,min(g.name) AS name FROM goal_issue_links l JOIN names g ON g.id=l.goal_id
    GROUP BY l.issue_id${selected}
  ) goal_order ON goal_order.issue_id=i.id AND ${issueScope(allowed)}`;
}

function goalPredicate({operator, operands, allowedProjects, bind, invalid, checkValue, negated,
  addOrderedJoin, constantSortValue}: QueryFieldPredicate) {
  if (!operators.some(value => value === operator)) invalid('fieldOperator');
  const project = issueScope(allowedProjects);
  const links = `SELECT l.issue_id ${memberships} WHERE ${scoped(allowedProjects)}`;
  const present = `(${project} AND i.id IN (${links}))`;
  const empty = (operator === '=' || operator === '!=') && operands[0]?.token.kind === 'word' &&
    !operands[0].args && operands[0].token.text.toUpperCase() === 'EMPTY';
  if (empty || operator === 'IS EMPTY' || operator === 'IS NOT EMPTY') {
    if (operator === '=' || operator === 'IS EMPTY') {
      constantSortValue?.('goals', 'NULL::text');
      return 'NOT ' + present;
    }
    return present;
  }
  const conditions = operands.map(operand => {
    if (operand.args) invalid('unknownFunction', operand);
    checkValue(operand, goalExists);
    return named(bind(operand.token.text) + '::text');
  });
  const negative = operator === '!=' || operator === 'NOT IN';
  const condition = conditions.join(' OR ');
  if (addOrderedJoin?.('goals', orderGoals(allowedProjects, condition, negative)))
    return 'goal_order.issue_id IS NOT NULL';
  const matches = `${links} AND (${condition})`;
  const matched = `(${project} AND i.id IN (${matches}))`;
  if (negative) return `CASE WHEN ${present} THEN NOT ${matched} END`;
  return negated ? `CASE WHEN ${present} THEN ${matched} END` : matched;
}

registerQueryField('goals', {
  kind: 'string',
  expression: 'NULL::text',
  operators,
  predicate: goalPredicate,
  sort(allowed, {addJoin, constraints}) {
    const {constant, joined} = constraints('goals');
    if (constant) return constant;
    if (!joined) addJoin(orderGoals(allowed));
    return 'goal_order.name';
  },
  column: {expression: allowed => `CASE WHEN ${issueScope(allowed)} THEN (
    SELECT array_agg(g.name ORDER BY lower(g.name),g.id) ${memberships} WHERE l.issue_id=i.id AND ${scoped(allowed)}
  ) END`},
  suggestions: allowed => `SELECT g.id::text AS value,g.name AS label FROM project_goals g WHERE ${scoped(allowed)}`,
  countPageMatches: true,
  compactRows: true,
  heapPage: true,
  heapOrder: true,
});
