import type {Field, QueryFieldPredicate} from './fields';

const operators = ['=', '!=', 'IN', 'NOT IN', 'IS EMPTY', 'IS NOT EMPTY'] as const;
const effectiveLevels = `SELECT id,name,scheme_level_id AS canonical,id AS effective_id FROM permission_levels WHERE NOT retiring
    UNION ALL
    SELECT old.id,target.name,target.scheme_level_id,target.id
    FROM permission_levels old JOIN permission_levels target ON target.id=old.replacement_level_id
    WHERE old.retiring AND NOT target.retiring`;
const rankedLevels = `SELECT l.id,dense_rank() OVER (ORDER BY l.name) AS position FROM (${effectiveLevels}) l`;
function matchingLevels(terms: string, negative: boolean) {
  return `SELECT l.id FROM (${effectiveLevels}) l WHERE ${negative ? 'NOT ' : ''}EXISTS (
    SELECT 1 FROM unnest(${terms}::text[]) term
    WHERE lower(l.name)=lower(term) OR l.effective_id::text=lower(term) OR l.canonical::text=lower(term)
  )`;
}
export type SecurityLevelSubset = {terms: string[]; negative: boolean};
export function uniformSecurityLevelSort({terms, negative}: SecurityLevelSubset) {
  return {
    sql: `SELECT min(position) AS position FROM (${rankedLevels}) ranked
      WHERE id = ANY(ARRAY(${matchingLevels('$1', negative)}))
      HAVING min(position)=max(position)`,
    values: [terms],
  };
}
const emptyLevel = `(i.security_level_id IS NULL OR i.security_level_id = ANY(ARRAY(
  SELECT id FROM permission_levels WHERE retiring AND replacement_level_id IS NULL
)))`;

function predicate({operator, operands, negated, bind, invalid, restrictSecurityLevelSort}: QueryFieldPredicate) {
  if (!operators.some(candidate => candidate === operator)) invalid('fieldOperator');
  const literals = operands.filter(value => {
    if (value.args) invalid('fieldFunction', value);
    return value.token.kind !== 'word' || value.token.text.toLowerCase() !== 'empty';
  });
  const includesEmpty = literals.length !== operands.length;
  if (operator === 'IS EMPTY' || (operator === '=' && includesEmpty)) return emptyLevel;
  if (operator === 'IS NOT EMPTY' || (operator === '!=' && includesEmpty)) return 'NOT ' + emptyLevel;
  const negative = operator === '!=' || operator === 'NOT IN';
  const terms = literals.map(value => value.token.text);
  if (negative || !includesEmpty) restrictSecurityLevelSort?.({terms, negative});
  // Resolve physical IDs (including IDs still being moved) in an InitPlan.
  const match = `i.security_level_id = ANY(ARRAY(${matchingLevels(bind(terms), negative)}))`;
  const compare = negated ? `(${match}) IS TRUE` : match;
  return !negative && includesEmpty ? `(${emptyLevel} OR ${compare})` : compare;
}

export const securityLevelField: Field = {
  kind: 'string',
  // The uncorrelated subquery ranks the small level catalogue once. Lookups
  // avoid a join whose cardinality can be underestimated after a bulk transfer.
  expression: `((SELECT jsonb_object_agg(id::text,position) FROM (${rankedLevels}) ranked) ->> i.security_level_id::text)::bigint`,
  suggestions: `SELECT DISTINCT coalesce(l.canonical,l.effective_id)::text AS value,l.name AS label
    FROM (${effectiveLevels}) l WHERE EXISTS (SELECT 1 FROM visible i WHERE i.security_level_id=l.id)`,
  operators,
  countPageMatches: true,
  predicate,
};
