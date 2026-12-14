import {registerQueryField, type QueryFieldPredicate} from './fields';

const operators = ['=', '!=', 'IN', 'NOT IN', '>', '>=', '<', '<=', 'IS EMPTY', 'IS NOT EMPTY'] as const;

function lastViewed(c: QueryFieldPredicate) {
  const {operator, operands} = c;
  if (!operators.some(op => op === operator)) c.invalid('fieldOperator');
  const views = 'SELECT issue_id FROM query_issue_views WHERE user_id=' + c.bind(c.actorId) + '::uuid';
  const present = 'i.id IN (' + views + ')';
  const operand = operands[0];
  const empty = operand?.token.kind === 'word' && !operand.args && operand.token.text.toUpperCase() === 'EMPTY';
  if (operator === 'IS EMPTY' || operator === '=' && empty) return 'NOT (' + present + ')';
  if (operator === 'IS NOT EMPTY' || operator === '!=' && empty) {
    if (!c.seedCandidates) return present;
    c.seedCandidates(views, {batchIds: true});
    return 'TRUE';
  }

  const negative = operator === '!=' || operator === 'NOT IN';
  const cmp = operator === 'IN' || negative ? '=' : operator;
  const dates = operands.map(operand => 'viewed_at ' + cmp + ' ' + c.date(operand));
  const condition = (negative ? 'NOT ' : '') + '(' + dates.join(' OR ') + ')';
  const matching = views + ' AND (' + condition + ')';
  if (c.seedCandidates) {
    c.seedCandidates(matching, {batchIds: true});
    return 'TRUE';
  }
  return 'CASE WHEN i.id IN (' + matching + ') THEN TRUE WHEN i.id IN (' +
    views + ' AND (' + condition + ') IS FALSE) THEN FALSE END';
}

export const lastViewedField = 'lastViewed';

registerQueryField(lastViewedField, {
  kind: 'date', expression: 'query_last_view.viewed_at', countPageMatches: true, heapOrder: true,
  operators,
  compactRows: true,
  predicate: lastViewed,
  sort: (_projects, context) => {
    const views = context.withRelation('query_actor_views', () =>
      `SELECT issue_id,viewed_at FROM query_issue_views WHERE user_id=${context.actorId()}
        ${context.pageIssueIds ? 'AND issue_id=ANY(' + context.pageIssueIds + '::uuid[])' : ''}`);
    context.addJoin(`LEFT JOIN ${views} query_last_view ON query_last_view.issue_id=i.id`);
    return 'query_last_view.viewed_at';
  },
});

// A bounded prefix can fill the first page before the unseen issues, whose
// sort value is NULL. Use the same issue-ID tie breaker as the signed cursor.
export function recentViewedPrefix(actor: string, matches: string) {
  return `SELECT i.id, recent.viewed_at AS sort0
    FROM (SELECT issue_id,viewed_at FROM query_issue_views WHERE user_id=${actor}
      ORDER BY viewed_at DESC,issue_id DESC LIMIT 200) recent
    JOIN LATERAL (SELECT i.id ${matches} AND i.id=recent.issue_id LIMIT 1) i ON TRUE`;
}
