import {registerQueryField, type QueryFieldPredicate, type QueryValueRule} from '../query';

const operators = ['=', '!=', 'IN', 'NOT IN', 'IS EMPTY', 'IS NOT EMPTY'] as const;
const categoryMatches = (value: string) => `(lower(c.name)=lower(${value}) OR c.id::text=lower(${value}))`;
const readable = (projects: QueryFieldPredicate['allowedProjects']) =>
  `c.project_id IN (SELECT id FROM (${projects('categories.view')}) category_projects)`;
const check: QueryValueRule = {
  action: 'categories.view',
  matches: (value, allowed) => `SELECT 1 FROM project_issue_categories c JOIN ${allowed} p
    ON p.id=c.project_id WHERE ${categoryMatches(value)}`,
};

function ordered(projects: QueryFieldPredicate['allowedProjects'], withRelation: QueryFieldPredicate['withRelation']) {
  const catalogue = withRelation('query_category_sort_catalogue', () =>
    `SELECT c.id,lower(c.name) AS sort_name FROM project_issue_categories c WHERE ${readable(projects)}`);
  return `LEFT JOIN (
    SELECT l.issue_id,l.category_id,c.sort_name AS name
    FROM issue_categories l JOIN ${catalogue} c ON c.id=l.category_id
  ) category_sort ON category_sort.issue_id=i.id`;
}

function predicate(context: QueryFieldPredicate) {
  const {operator, operands, invalid, checkValue, allowedProjects, bind, addOrderedJoin, negated, withRelation} = context;
  if (!operators.some(candidate => candidate === operator)) invalid('fieldOperator');
  const empty = (operator === '=' || operator === '!=') &&
    operands[0]?.token.kind === 'word' && !operands[0].args && operands[0].token.text.toUpperCase() === 'EMPTY';
  const scope = readable(allowedProjects);
  const links = `SELECT l.issue_id FROM issue_categories l JOIN project_issue_categories c ON c.id=l.category_id WHERE ${scope}`;
  const present = `(i.id IN (${links}))`;
  const joined = addOrderedJoin?.('issueCategory', ordered(allowedProjects, withRelation));
  const membership = joined ? '(category_sort.issue_id IS NOT NULL)' : present;
  if (operator === 'IS EMPTY' || operator === 'IS NOT EMPTY' || empty)
    return operator === 'IS EMPTY' || operator === '=' ? 'NOT ' + membership : membership;
  const terms = operands.map(operand => {
    if (operand.args) invalid('unknownFunction', operand);
    checkValue(operand, check);
    return categoryMatches(bind(operand.token.text) + '::text');
  }).join(' OR ');
  const matchingCategories = `SELECT c.id FROM project_issue_categories c WHERE ${scope} AND (${terms})`;
  const negative = operator === '!=' || operator === 'NOT IN';
  if (joined) return `category_sort.category_id ${negative ? 'NOT ' : ''}IN (${matchingCategories})`;
  const matching = `(i.id IN (SELECT l.issue_id FROM issue_categories l WHERE l.category_id ${negative ? 'NOT ' : ''}IN (${matchingCategories})
    ${negative ? `AND l.project_id IN (SELECT id FROM (${allowedProjects('categories.view')}) category_projects)` : ''}))`;
  return negated ? `(CASE WHEN ${present} THEN ${matching} END)` : matching;
}

registerQueryField('issueCategory', {
  kind: 'string',
  expression: 'category_sort.name',
  sort: (projects, {addJoin, constraints, withRelation}) => {
    if (!constraints('issueCategory').joined) addJoin(ordered(projects, withRelation));
    return 'category_sort.name';
  },
  column: {expression: (projects, {withRelation}) => {
    const allowed = withRelation('query_category_column_projects', () => projects('categories.view'));
    return `(SELECT c.name FROM issue_categories l JOIN project_issue_categories c ON c.id=l.category_id
      WHERE l.issue_id=i.id AND l.project_id IN (SELECT id FROM ${allowed}))`;
  }},
  operators,
  countPageMatches: true,
  compactRows: true,
  heapPage: true,
  heapOrder: true,
  predicate,
  suggestions: projects => `SELECT c.id::text AS value,c.name AS label FROM project_issue_categories c WHERE ${readable(projects)}`,
});
