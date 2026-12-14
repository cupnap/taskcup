import {projectKeySchema} from '@taskcup/shared';
import {emptyOperand, uuid} from './compiler-scope';
import type {queryFieldAt} from './fields';
import type {Expression, Token} from './parser';

type Predicate = Extract<Expression, {kind: 'predicate'}>;
type FieldAt = (token: Token) => ReturnType<typeof queryFieldAt>;
type Source = {labels: string[]; projects: string[]};

export function issueSourceProbe(fieldAt: FieldAt) {
  const clauses = new Map<Predicate, Source>();
  const register = (node: Predicate, sql: string, positive: boolean) => {
    if (!positive || !['=', 'IN'].includes(node.operator) ||
        node.values.some(operand => operand.args || emptyOperand(operand))) return;
    const field = fieldAt(node.field);
    if (field && !field.quoted && field.name === 'labels') clauses.set(node, {labels: [sql], projects: []});
    if (field && !field.quoted && field.name === 'project' && node.values.every(({token}) =>
      token.kind === 'word' && (uuid.test(token.text) || projectKeySchema.safeParse(token.text).success))) {
      // UUID comparisons in an OR can use the joined project alias. This
      // index probe has only issue rows; the full query rechecks the project.
      clauses.set(node, {labels: [], projects: [sql.replaceAll('p.id', 'i.project_id')]});
    }
  };
  // An AND can use any necessary condition. For an OR, every branch
  // must be covered by an indexed predicate. The match plan rechecks TQL.
  function candidate(node: Expression): Source | undefined {
    if (node.kind === 'predicate') return clauses.get(node);
    if (node.kind === 'not') return;
    const parts = node.children.map(candidate);
    if (node.kind === 'and') return parts.find(part => part?.labels.length) ?? parts.find(part => part);
    if (parts.every(part => part !== undefined)) {
      return {labels: parts.flatMap(part => part.labels), projects: parts.flatMap(part => part.projects)};
    }
  }
  return {
    register,
    labels: (node?: Expression) => {
      const source = node && candidate(node);
      if (!source?.labels.length) return;
      const disjunction = (parts: string[]) => '(' + parts.join(' OR ') + ')';
      return {
        labels: disjunction(source.labels),
        projects: source.projects.length ? disjunction(source.projects) : undefined,
      };
    },
  };
}

export function negateWithEmpty(node: Extract<Expression, {kind: 'and' | 'or'}>, fieldAt: FieldAt) {
  if (node.kind !== 'or' || node.children.length !== 2) return;
  const [left, right] = node.children;
  const [missing, opposite] = left?.kind === 'not' ? [right, left] : [left, right];
  if (missing?.kind !== 'predicate' || opposite?.kind !== 'not' || opposite.child.kind !== 'predicate') return;
  const comparison = opposite.child;
  if (missing.operator !== 'IS EMPTY' || !['=', '<', '<=', '>', '>=', 'IN', '~'].includes(comparison.operator)
    || emptyOperand(comparison.values[0])) return;
  const field = fieldAt(missing.field);
  if (field?.emptyAwareNegation && field.operators?.includes('IS EMPTY') && field === fieldAt(comparison.field))
    return comparison;
}
