import {constantNameMatches, constantText, localeSql} from '../../core/issue-constant-text';
import {queryLanguage, registerQueryField, type QueryFieldPredicate, type QueryValueRule} from '../query';

const operators = ['=', '!=', 'IN', 'NOT IN', 'IS EMPTY', 'IS NOT EMPTY', 'WAS', 'CHANGED'] as const;
const matches = (value: string) =>
  `(${constantNameMatches('resolution', 'r', value)}
    OR r.id::text=lower(${value}) OR r.legacy_key IN (
    lower(${value}),
    CASE lower(${value})
      WHEN 'готово' THEN 'done'
      WHEN 'won''t do' THEN 'wont_do'
      WHEN 'won’t do' THEN 'wont_do'
      WHEN 'не будет сделано' THEN 'wont_do'
      WHEN 'дубликат' THEN 'duplicate'
      WHEN 'cannot reproduce' THEN 'cannot_reproduce'
      WHEN 'не воспроизводится' THEN 'cannot_reproduce'
    END
  ))`;
const knownResolution: QueryValueRule = {
  matches: value => `SELECT 1 FROM issue_resolutions r WHERE ${matches(value)}`,
};

type Operand = QueryFieldPredicate['operands'][number];
function emptyResolution(operand?: Operand) {
  if (!operand || operand.args) return false;
  const text = operand.token.text.toLowerCase();
  return text === 'unresolved' || text === 'не решена' || (text === 'empty' && operand.token.kind === 'word');
}
const catalogueMatches = (values: string) =>
  `SELECT DISTINCT r.id,r.legacy_key FROM unnest(${values}::text[]) value
    JOIN issue_resolutions r ON ${matches('value')}`;
const historyKeys = 'CROSS JOIN LATERAL (VALUES (to_jsonb(r.id::text)),(to_jsonb(r.legacy_key))) AS alias(value)';
const hasResolution = (ids: string) => `i.resolution_id=ANY(ARRAY(${ids}))`;

function resolutionPredicate({
  operator, operands, historyFilter, historyByActor, changedFrom, changedTo, bind, checkValue, invalid, negated,
}: QueryFieldPredicate) {
  if (!operators.some(candidate => candidate === operator)) invalid('fieldOperator');
  const operand = operands[0];
  const empty = emptyResolution(operand);
  const literal = (value: Operand) => {
    if (value.args) invalid('fieldFunction', value);
    checkValue(value, knownResolution);
    return value.token.text;
  };
  if (operator === 'IS EMPTY' || (operator === '=' && empty)) return 'i.resolution_id IS NULL';
  if (operator === 'IS NOT EMPTY' || (operator === '!=' && empty)) return 'i.resolution_id IS NOT NULL';
  if (operator === 'CHANGED') {
    const filters = ["h.field='resolution'"];
    if (historyFilter) filters.push(historyFilter);
    const endpoints = [['old_value', changedFrom], ['new_value', changedTo]] as const;
    for (const [column, value] of endpoints) {
      if (!value) continue;
      filters.push(emptyResolution(value) ? `h.${column}='null'::jsonb` :
        `h.${column} IN (SELECT alias.value FROM (${catalogueMatches(bind([literal(value)]))}) r ${historyKeys})`);
    }
    return `i.id IN (SELECT h.issue_id FROM issue_history h WHERE ${filters.join(' AND ')})`;
  }
  if (operator === 'WAS' && empty) {
    const history = (side: 'old_value' | 'new_value') =>
      `SELECT h.issue_id FROM issue_history h WHERE h.field='resolution' AND h.${side}='null'::jsonb
      ${historyFilter ? ' AND ' + historyFilter : ''}`;
    const prior = [...(historyByActor ? [] : [history('old_value')]), history('new_value')].join(' UNION ALL ');
    return `(${historyFilter ? '' : 'i.resolution_id IS NULL OR '}i.id IN (${prior}))`;
  }
  const values = operands.filter(value => !emptyResolution(value));
  const includesEmpty = values.length !== operands.length;
  const negative = operator === '!=' || operator === 'NOT IN';
  if (!values.length) return negative ? 'i.resolution_id IS NOT NULL' : 'i.resolution_id IS NULL';
  const catalogue = catalogueMatches(bind(values.map(literal)));
  // Resolve catalogue values once. Scalar array predicates can use the
  // resolution and history indexes without joining the issue heap to the catalogue.
  const current = hasResolution(`SELECT id FROM (${catalogue}) matching_resolution`);
  if (operator === 'WAS') {
    const aliases = `ARRAY(SELECT alias.value FROM matching_resolution r ${historyKeys} WHERE alias.value IS NOT NULL)`;
    const history = (side: 'old_value' | 'new_value') =>
      `SELECT h.issue_id FROM issue_history h WHERE h.field='resolution'
       AND h.${side}=ANY(${aliases})${historyFilter ? ' AND ' + historyFilter : ''}`;
    const prior = [...(historyByActor ? [] : [history('old_value')]), history('new_value')].join(' UNION ALL ');
    return `(${historyFilter ? '' : current + ' OR '}i.id IN (
      WITH matching_resolution AS MATERIALIZED (${catalogue}) ${prior}
    ))`;
  }
  const matching = includesEmpty ? `(i.resolution_id IS NULL OR ${current})` : current;
  if (negative) return `NOT (${matching})`;
  // Make the partial index eligible for positive comparisons under stale estimates.
  return includesEmpty || negated ? matching : `(i.resolution_id IS NOT NULL AND ${matching})`;
}

registerQueryField('resolution', {
  kind: 'string',
  expression: 'i.resolution_id',
  compactRows: true,
  countPageMatches: true,
  sortJoin: 'LEFT JOIN (SELECT id,position FROM issue_resolutions OFFSET 0) query_resolution ON query_resolution.id=i.resolution_id',
  sort: 'query_resolution.position',
  suggestions: () => `SELECT r.id::text AS value,${constantText('r', localeSql(queryLanguage()))} AS label
    FROM issue_resolutions r WHERE r.retired_at IS NULL UNION ALL SELECT 'Unresolved','Unresolved'`,
  column: {
    expression: () => constantText('query_resolution', localeSql(queryLanguage())),
    join: 'LEFT JOIN issue_resolutions query_resolution ON query_resolution.id=i.resolution_id',
  },
  operators,
  changedOperands: true,
  predicate: resolutionPredicate,
});
