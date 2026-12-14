import {entityPropertyKeySchema, idSchema, remoteGlobalIdSchema} from '@taskcup/shared';
import {backfillReady, backfillTailSql} from '../../core';
import {selectablePerson} from '../../core/selectable-people';
import {
  hierarchyCompletionFunctions, hierarchySetFunctions, inactiveUsers, issueKeyFunctions,
  queryCreatorSql, queryMembersSql, registerQueryField, registerQueryFieldPath, registerQuerySearchSource, wholeTablePass,
  type QueryFieldPredicate, type QuerySetFunction,
} from '../query';
import {participationBackfill} from './backfill';

const simpleOperators = ['=', '!=', 'IN', 'NOT IN', 'IS EMPTY', 'IS NOT EMPTY'] as const;
const numbers = ['>', '>=', '<', '<='] as const;
const propertyOperators = [...simpleOperators, ...numbers] as const;
const issueKey = "(p.key || '-' || i.number)";

registerQueryField('creator', {
  kind: 'user', expression: 'creator.name',
  get id() { return queryCreatorSql(); },
  get join() { return 'JOIN users creator ON creator.id=' + queryCreatorSql(); },
  operators: simpleOperators,
  ...inactiveUsers(queryCreatorSql),
});
for (const name of ['startDate', 'Start date']) {
  registerQueryField(name, {kind: 'date', expression: 'i.start_date', countPageMatches: true, history: {key: 'startDate', indexedCurrent: true},
    ...(name === 'startDate' && {column: {expression: 'i.start_date', date: 'day'}})});
}

registerQuerySearchSource('environment', 'environment');
registerQueryField('environment', {
  kind: 'search', expression: 'i.environment', search: 'environment', sort: 'i.environment', heapPage: true, heapOrder: true,
  history: {key: 'environment'},
  column: {expression: 'i.environment'},
  // Only a required match reads the column. Other text predicates compare the
  // issue ID with the indexed matches of the source.
  compactRows: ({operator, positive, required}) =>
    (operator === '~' || operator === '!~') && !(required && positive === (operator === '~')),
});

for (const [key, alias, column] of [
  ['epicName', 'Epic Name', 'epic_name'],
  ['epicColor', 'Epic Color', 'epic_color'],
  ['epicStatus', 'Epic Status', 'epic_status'],
] as const) {
  for (const name of [key, alias]) {
    registerQueryField(name, {
      kind: 'string', expression: 'i.' + column,
      countPageMatches: true,
      history: {key},
      ...(name === key && {column: {expression: 'i.' + column}}),
    });
  }
}

function flagPredicate(context: QueryFieldPredicate) {
  const {operator, operands, invalid} = context;
  if (operator === 'IS EMPTY') return 'NOT i.flagged';
  if (operator === 'IS NOT EMPTY') return 'i.flagged';
  if (!simpleOperators.some((supported) => supported === operator)) invalid('fieldOperator');
  const matches = operands.map((operand) => {
    if (operand.args) invalid('fieldFunction', operand);
    switch (operand.token.text.toLowerCase()) {
      case 'impediment':
      case 'true':
        return true;
      case 'false':
        return false;
      case 'empty':
        if (operand.token.kind === 'word') return false;
    }
    return invalid('unknownValue', operand);
  });
  const negative = operator === '!=' || operator === 'NOT IN';
  if (matches.includes(true) && matches.includes(false)) return negative ? 'FALSE' : 'TRUE';
  return matches[0] === negative ? 'NOT i.flagged' : 'i.flagged';
}
const impediment = "CASE WHEN i.flagged THEN 'Impediment' END";
registerQueryField('flagged', {
  kind: 'string', expression: impediment, sort: 'i.flagged', column: {expression: impediment},
  operators: simpleOperators, predicate: flagPredicate, countPageMatches: true,
});

function personPredicate(table: 'issue_votes' | 'issue_watchers', count: string, context: QueryFieldPredicate) {
  const {operator, operands, invalid, bind, actorId, issueReadGrants, readableParticipants, negated} = context;
  if (!simpleOperators.some((supported) => supported === operator)) invalid('fieldOperator');
  const exists = backfillReady(participationBackfill) ? '(' + count + '>0)' : '(i.id IN (SELECT issue_id FROM ' + table + '))';
  if (operator === 'IS EMPTY' || operator === 'IS NOT EMPTY') {
    return operator === 'IS EMPTY' ? 'NOT ' + exists : exists;
  }
  const mine = () => 'SELECT issue_id FROM ' + table + ' WHERE user_id=' + bind(actorId) + '::uuid';
  const others: string[] = [];
  let checkSelf = false;
  for (const operand of operands) {
    const {token, args} = operand;
    if (!args) {
      if (token.kind === 'word' && token.text.toUpperCase() === 'EMPTY' && operands.length === 1) {
        if (operator === '=' || operator === '!=') return operator === '=' ? 'NOT ' + exists : exists;
      }
      if (token.text.toLowerCase() === actorId) checkSelf = true;
      else {
        const user = bind(token.text);
        const byName = 'voter.name=' + user;
        others.push(idSchema.safeParse(token.text).success ? '(' + byName + ' OR voter.id=' + user + '::uuid)' : byName);
      }
      continue;
    }
    if (token.text.toLowerCase() === 'currentuser' && !args.length) {
      checkSelf = true;
      continue;
    }
    if (token.text.toLowerCase() !== 'membersof' || args.length !== 1 || !['IN','NOT IN'].includes(operator))
      invalid('unknownFunction', operand);
    others.push('voter.id IN (' + queryMembersSql(args[0]!.text, context) + ')');
  }
  const negative = operator === '!=' || operator === 'NOT IN';
  if (!others.length) {
    const self = checkSelf ? '(i.id IN (' + mine() + ')) IS TRUE' : 'FALSE';
    return negative ? 'NOT (' + self + ')' : self;
  }
  const grants = issueReadGrants('issue-extras.watchers.view');
  const actor = bind(actorId) + '::uuid';
  const canSee = `i.project_id IN (SELECT id FROM ${grants} WHERE general)
    OR (i.author_id=${actor} AND i.project_id IN (SELECT id FROM ${grants} WHERE author))
    OR (i.assignee_id=${actor} AND i.project_id IN (SELECT id FROM ${grants} WHERE assignee))`;
  const memberships = `SELECT m.issue_id,voter.id AS user_id FROM users voter
    JOIN ${table} m ON m.user_id=voter.id
    WHERE ${selectablePerson('voter')} AND (${others.join(' OR ')}) AND ${wholeTablePass('m')}`;
  const matches = readableParticipants(memberships);
  if (!checkSelf && !negated) return '((' + canSee + ') AND ' + (negative ? 'NOT ' : '') + matches + ')';
  // In a negated expression the absent grant must stay NULL rather than become a match.
  const self = checkSelf && 'i.id IN (' + mine() + ')';
  const permitted = `(CASE WHEN ${canSee} THEN ${matches} END)`;
  const combined = self ? '(' + self + ' OR ' + permitted + ')' : permitted;
  return negative ? 'NOT ' + combined : combined;
}

const remoteMatches: QuerySetFunction = (operand, context) => {
  const ids = operand.args.map(({text}) => text);
  if (!ids.length || ids.length > 100 || ids.some((id) => !remoteGlobalIdSchema.safeParse(id).success))
    context.invalid('unknownFunction', operand);
  const matches = 'SELECT DISTINCT issue_id FROM issue_remote_links WHERE global_id=ANY(' + context.bind(ids) + '::text[])';
  if (context.seedCandidates) {
    context.seedCandidates(matches);
    return 'TRUE';
  }
  return 'i.id IN (' + matches + ')';
};
registerQueryField('issue', {
  kind: 'string', id: 'i.id', expression: issueKey, heapOrder: true,
  completionFunctions: [...hierarchyCompletionFunctions, ...issueKeyFunctions.completionFunctions],
  setFunctions: new Map([
    ...hierarchySetFunctions,
    ...issueKeyFunctions.setFunctions,
    ['issueswithremotelinksbyglobalid', {withArguments: remoteMatches, suggestion: 'issuesWithRemoteLinksByGlobalId("")'}],
    ['workitemswithremotelinksbyglobalid', {withArguments: remoteMatches}],
  ]),
});
for (const [count, person, table] of [
  ['votes','voter','issue_votes'], ['watchers','watcher','issue_watchers'],
] as const) {
  const expression = 'i.' + count + '_count';
  const totals = 'legacy_' + count;
  registerQueryField(count, {
    kind: 'number', nonNullSort: true, countPageMatches: true,
    column: {expression},
    fallbackPageColumns: [count + '_count'],
    get expression() { return backfillReady(participationBackfill) ? expression : 'coalesce(' + expression + ',' + totals + '.total,0)'; },
    get heapOrder() { return !backfillReady(participationBackfill); },
    scopedJoin({issues}) {
      if (!backfillReady(participationBackfill)) return `LEFT JOIN (
        SELECT issue_id,count(*)::int AS total FROM ${table}
        WHERE ${backfillTailSql(participationBackfill, 'issue_id')}
          AND issue_id IN (SELECT id FROM (${issues}) candidate WHERE ${count}_count IS NULL)
        GROUP BY issue_id
      ) ${totals} ON ${totals}.issue_id=i.id AND ${expression} IS NULL`;
    },
    operators: ['=', '!=', 'IN', 'NOT IN', ...numbers],
  });
  registerQueryField(person, {
    kind: 'user', expression: 'i.id', sort: false, operators: simpleOperators, countPageMatches: true, heapPage: true,
    suggestions: 'SELECT NULL::text AS value,NULL::text AS label WHERE FALSE',
    predicate: (context) => personPredicate(table, expression, context),
  });
}

const jsonNumber = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:e[+-]?[0-9]{1,3})?$/i;
function propertyLiteral(raw: string, quoted: boolean) {
  const lower = raw.toLowerCase();
  if (!quoted && (lower === 'true' || lower === 'false')) return {type: 'boolean', json: lower};
  if (!quoted && jsonNumber.test(raw)) return {type: 'number', json: raw};
  return {type: 'string', json: JSON.stringify(raw)};
}

function propertyPredicate(rows: string, context: QueryFieldPredicate) {
  const {operator, operands, invalid, bind} = context;
  if (operator === '~' || operator === '!~') invalid('unindexedPropertyText');
  if (!propertyOperators.some((allowed) => allowed === operator)) invalid('fieldOperator');
  const known = 'i.id IN (SELECT issue_id FROM (' + rows + ') property WHERE leaf IS NOT NULL)';
  if (operator === 'IS EMPTY' || operator === 'IS NOT EMPTY') return operator === 'IS EMPTY' ? 'NOT ' + known : known;
  if ((operator === '=' || operator === '!=') && operands[0]?.token.kind === 'word' &&
      !operands[0].args && operands[0].token.text.toUpperCase() === 'EMPTY')
    return operator === '=' ? 'NOT ' + known : known;
  const negative = operator === '!=' || operator === 'NOT IN';
  const compare = negative || operator === 'IN' ? '=' : operator;
  const matches = operands.map((operand) => {
    if (operand.args) invalid('fieldFunction', operand);
    const {type, json} = propertyLiteral(operand.token.text, operand.token.kind === 'string');
    const param = bind(json) + '::jsonb';
    const scalar = "(jsonb_typeof(leaf)='" + type + "' AND leaf " + compare + ' ' + param + ')';
    if (compare !== '=') return `CASE WHEN jsonb_typeof(leaf)='array' THEN EXISTS (
      SELECT 1 FROM jsonb_array_elements(leaf) element
      WHERE jsonb_typeof(element)='${type}' AND element ${compare} ${param}
    ) ELSE ${scalar} END`;
    // Scalar containment also matches scalar members of a JSON array.
    return 'leaf @> ' + param;
  });
  const match = '(' + matches.join(' OR ') + ')';
  const matched = 'SELECT issue_id FROM (' + rows + ') property WHERE ' +
    (negative ? 'NOT ' : '') + match;
  const hit = '(i.id IN (' + matched + ')) IS TRUE';
  return context.negated ? `(CASE WHEN ${known} THEN ${hit} END)` : hit;
}

registerQueryFieldPath('issue.property', ({key, path}, bind) => {
  if (!entityPropertyKeySchema.safeParse(key).success) return undefined;
  const propertyKey = bind(key, 'text');
  const leaf = path.length ? 'p.value #> ' + bind(path, 'text[]') : 'p.value';
  const rows = `SELECT p.issue_id,NULLIF(${leaf},'null'::jsonb) AS leaf FROM issue_properties p WHERE p.key=${propertyKey}`;
  return {
    kind: 'string', expression: 'NULL', sort: false, sortError: 'unindexedPropertySort', countPageMatches: true, heapPage: true,
    predicate: (context) => propertyPredicate(rows, context),
  };
});
