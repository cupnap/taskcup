import {idSchema, workflowApprovalStateSchema} from '@taskcup/shared';
import {registerQueryField, type QueryFieldPredicate} from '../query';

const operators = ['=', '!=', 'IN', 'NOT IN', 'IS EMPTY', 'IS NOT EMPTY'] as const;
const approvalJoin = `LEFT JOIN workflow_approval_search approval_search
  ON approval_search.issue_id=i.id AND approval_search.project_id=i.project_id`;
const approverIds = 'approval_search.approver_ids';

function approvalFilter(context: QueryFieldPredicate, kind: 'state' | 'person') {
  const {bind, invalid, operands, operator, negated} = context;
  if (!operators.some(allowed => allowed === operator)) invalid('fieldOperator');
  const state = kind === 'state';
  const present = state ? 'approval_search.state IS NOT NULL' : `(cardinality(${approverIds})>0) IS TRUE`;
  const empty = operator === 'IS EMPTY' || operator === 'IS NOT EMPTY' ||
    ((operator === '=' || operator === '!=') && operands[0]?.token.kind === 'word' &&
      !operands[0].args && operands[0].token.text.toUpperCase() === 'EMPTY');
  const negative = operator === '!=' || operator === 'NOT IN';
  if (empty) return operator === 'IS NOT EMPTY' || negative ? present : 'NOT (' + present + ')';

  let matches: string;
  if (state) {
    const states = operands.map(operand => {
      const value = operand.token.text.toLowerCase();
      if (operand.args || !workflowApprovalStateSchema.safeParse(value).success) invalid('unknownValue', operand);
      return value;
    });
    matches = 'approval_search.state=ANY(' + bind(states) + '::text[])';
  } else {
    const ids: string[] = [];
    const names: string[] = [];
    for (const operand of operands) {
      const value = operand.token.text.toLowerCase();
      if (operand.args) {
        if (value !== 'currentuser' || operand.args.length) invalid('unknownFunction', operand);
        ids.push(context.currentUserId);
      } else if (idSchema.safeParse(value).success) {
        ids.push(value);
      } else {
        names.push(value);
      }
    }
    // PostgreSQL resolves all requested display names in one InitPlan. The
    // projected roster supports direct overlap for both positive and negative
    // comparisons without expanding any round into its participant rows.
    const knownIds = bind(ids) + '::uuid[]';
    const candidates = names.length ? knownIds + ' || ARRAY(SELECT id FROM users WHERE lower(name)=ANY(' + bind(names) + '::text[]))'
      : knownIds;
    matches = approverIds + ' && (' + candidates + ')';
    if (!negative && !negated && context.seedCandidates) {
      // A mandatory approver predicate can start at the roster GIN index and
      // probe visibility by issue ID. Keep the matched projection for status
      // filtering and sorting, and validate its project against the live issue.
      context.seedCandidates(`SELECT approval_search.* FROM workflow_approval_search approval_search WHERE ${matches}`,
        {join: {alias: 'approval_search', replaces: approvalJoin}});
      return 'approval_search.project_id=i.project_id';
    }
  }
  if (negative) return '(' + present + ' AND NOT (' + matches + '))';
  return negated ? '(CASE WHEN ' + present + ' THEN ' + matches + ' END)' : matches;
}

registerQueryField('approvalStatus', {
  kind: 'string', expression: 'approval_search.state', join: approvalJoin, operators,
  countPageMatches: true, heapPage: true, heapOrder: true, compactRows: true,
  choices: workflowApprovalStateSchema.options,
  predicate: context => approvalFilter(context, 'state'),
});
registerQueryField('approver', {
  kind: 'string', expression: 'approval_search.approver_name', join: approvalJoin, operators,
  countPageMatches: true, heapPage: true, heapOrder: true, compactRows: true,
  suggestions: false, functions: ['currentUser()'],
  predicate: context => approvalFilter(context, 'person'),
});
