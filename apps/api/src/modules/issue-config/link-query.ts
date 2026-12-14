import {registerQueryField, type QueryFieldPredicate, type QueryValueRule} from '../query';

const operators = ['=', '!=', 'IN', 'NOT IN'] as const;
const englishKeys = new Map([
  ['is blocked by', 'blockedby'],
  ['is duplicated by', 'duplicatedby'],
  ['is cloned by', 'clonedby'],
  ['relates to', 'relates'],
]);
const englishCase = [...englishKeys].map(([label, key]) => `WHEN '${label}' THEN '${key}'`).join(' ');

const catalogueValue: QueryValueRule = {
  matches: value => `SELECT FROM issue_link_types lt WHERE lt.retired_at IS NULL AND
    (lower(${value}) IN (lt.id::text,lower(lt.name),lower(lt.outward_key),lower(lt.inward_key),lower(lt.outward),lower(lt.inward))
      OR CASE lower(${value}) ${englishCase} END IN (lower(lt.outward_key),lower(lt.inward_key)))`,
};

const fieldName = 'issueLinkType';
type VisiblePeer = QueryFieldPredicate['visiblePeer'];
function modes(parameter?: string) {
  const condition = (side: 'outward' | 'inward') => parameter
    ? `(lower(lt.name)=ANY(${parameter}) OR lt.id::text=ANY(${parameter})
      OR lower(lt.${side}_key)=ANY(${parameter}) OR lower(lt.${side})=ANY(${parameter}))`
    : 'TRUE';
  return `WITH modes AS MATERIALIZED (
    SELECT lt.outward_key,lt.outward,lt.inward,${condition('outward')} AS match_outward,
      ${condition('inward')} AS match_inward FROM issue_link_types lt
  )`;
}

function visibleDirections(visiblePeer: VisiblePeer, matchingOnly = false) {
  const select = (side: 'outward' | 'inward', source: 'source_id' | 'target_id', peer: 'source_id' | 'target_id') => {
    const columns = matchingOnly ? '' : `,modes.${side} AS label,modes.match_${side} AS matched`;
    const match = matchingOnly ? ` AND modes.match_${side}` : '';
    return `SELECT l.${source} AS issue_id${columns} FROM issue_links l JOIN modes ON modes.outward_key=l.kind
      WHERE ${visiblePeer('l.' + peer)}${match}`;
  };
  return select('outward','source_id','target_id') + ' UNION ALL ' + select('inward','target_id','source_id');
}

function sortRows(visiblePeer: VisiblePeer, parameter?: string) {
  return `${modes(parameter)} SELECT edge.issue_id,min(edge.label) AS label
    FROM (${visibleDirections(visiblePeer)}) edge GROUP BY edge.issue_id
    ${parameter ? 'HAVING bool_or(edge.matched)' : ''}`;
}

const sortJoin = (relation: string) => 'LEFT JOIN ' + relation + ' link_type_sort ON link_type_sort.issue_id=i.id';

function linkPredicate({operator, operands, bind, checkValue, invalid, visiblePeer, addOrderedJoin, withRelation, seedCandidates}: QueryFieldPredicate) {
  if (!operators.some(candidate => candidate === operator)) invalid('fieldOperator');
  for (const operand of operands) {
    if (operand.args) invalid('fieldFunction', operand);
    checkValue(operand, catalogueValue);
  }
  const literals = operands.flatMap(({token}) => {
    const label = token.text.toLowerCase();
    const english = englishKeys.get(label);
    return english ? [label, english] : [label];
  });
  const values = bind(literals) + '::text[]';
  const negative = operator === '!=' || operator === 'NOT IN';
  if (!negative && addOrderedJoin) {
    const relation = withRelation('query_link_type_matching_sort', () => sortRows(visiblePeer, values));
    if (addOrderedJoin(fieldName, sortJoin(relation))) {
      seedCandidates?.('SELECT issue_id FROM ' + relation, {batchIds: true});
      return 'link_type_sort.issue_id IS NOT NULL';
    }
  }
  const matching = `${modes(values)} ${visibleDirections(visiblePeer, true)}`;
  return '(i.id ' + (negative ? 'NOT IN (' : 'IN (') + matching + ')) IS TRUE';
}

registerQueryField(fieldName, {
  kind: 'string',
  expression: 'link_type_sort.label',
  sort: (_projects, {addJoin, constraints, visiblePeer, withRelation}) => {
    if (!constraints(fieldName).joined) addJoin(sortJoin(withRelation('query_link_type_sort', () => sortRows(visiblePeer))));
    return 'link_type_sort.label';
  },
  predicate: linkPredicate,
  relatedIssues: true,
  countPageMatches: true,
  heapOrder: true,
  compactRows: true,
  operators,
  suggestions: `SELECT DISTINCT label AS value,label
    FROM issue_link_types CROSS JOIN LATERAL unnest(ARRAY[name,outward,inward]) label
    WHERE retired_at IS NULL`,
});
