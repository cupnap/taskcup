import {parseQueryFieldPath, type JqlClause, type JqlOperand, type JqlStructure} from '@taskcup/shared';
import {ApiError} from '../../core';
import type {Expression, Operand, QueryAst, Token} from './parser';

type Predicate = Extract<Expression, {kind:'predicate'}>;

function tokenEnd(query: string, token: Token) {
  if (token.kind !== 'string') return token.offset + token.text.length;
  const quote = query[token.offset];
  let index = token.offset + 1;
  while (index < query.length) {
    const char = query[index++];
    if (char === quote) break;
    if (char === '\\') index++;
  }
  return index;
}

function operandEnd(query: string, {token, args}: Operand) {
  return args ? query.indexOf(')', tokenEnd(query, args.at(-1) ?? token)) + 1 : tokenEnd(query, token);
}
function scalar(query: string, {token, args}: Operand): Exclude<JqlOperand, {values: unknown[]}> {
  if (args) return {function: token.text, arguments: args.map(arg => arg.text), encodedOperand: query.slice(token.offset, operandEnd(query, {token,args}))};
  return {value: token.text, encodedValue: query.slice(token.offset, tokenEnd(query, token))};
}
function list(query: string, operands: readonly Operand[]): JqlOperand {
  const first = operands[0]!;
  const last = operands.at(-1)!;
  const start = query.lastIndexOf('(', first.token.offset);
  const end = query.indexOf(')', operandEnd(query, last)) + 1;
  return {encodedOperand: query.slice(start, end), values: operands.map(value => scalar(query,value))};
}
function field(query: string, token: Token) {
  const path = token.kind === 'word' && parseQueryFieldPath(token.text);
  return {
    name: token.text, encodedName: query.slice(token.offset, tokenEnd(query, token)),
    ...(path && {property: [{entity: path.name.split('.')[0]!, key: path.key, path: path.path.join('.')}]}),
  };
}
function clause(query: string, entry: Expression): JqlClause {
  if (entry.kind === 'not') return {operator: 'not', clause: clause(query, entry.child)};
  if (entry.kind !== 'predicate') return {operator: entry.kind, clauses: entry.children.map(child => clause(query, child))};
  const operator = entry.operator === 'WAS' ?
    ['was', ...(entry.historyNegated ? ['not'] : []), ...(entry.historyList ? ['in'] : [])].join(' ')
    : entry.operator.toLowerCase();
  const predicates: {operator:string; operand:JqlOperand}[] = [];
  const historical = entry.history;
  const qualifiers = [
    ['from', entry.changedFrom], ['to', entry.changedTo],
    ['after', historical?.after], ['before', historical?.before], ['on', historical?.on],
  ] as const;
  for (const [operator, value] of qualifiers) if (value) predicates.push({operator, operand: scalar(query, value)});
  if (historical?.during) predicates.push({operator: 'during', operand: list(query, historical.during)});
  if (historical?.by?.length) {
    const first = historical.by[0]!;
    const wrapped = /\(\s*$/.test(query.slice(0, first.token.offset));
    predicates.push({operator:'by', operand: wrapped ? list(query, historical.by) : scalar(query, first)});
  }
  const first = entry.values[0];
  const operand = operator === 'changed' || !first ? undefined
    : operator.endsWith('in') && (entry.values.length > 1 || /\(\s*$/.test(query.slice(0, first.token.offset)))
      ? list(query, entry.values) : scalar(query, first);
  return {
    operator, field: field(query, entry.field),
    ...(operand && {operand}),
    ...(predicates.length && {predicates}),
  };
}
export function parsedStructure(query: string, ast: QueryAst): JqlStructure {
  return {
    ...(ast.where && {where: clause(query, ast.where)}),
    ...(ast.order.length && {orderBy: {fields: ast.order.map(entry => ({
      direction: entry.direction, field: field(query, entry.field), ...(entry.nulls === 'first' && {nulls: entry.nulls}),
    }))}}),
  };
}

export function searchError(error: unknown) {
  if (!(error instanceof ApiError)) throw error;
  const response = error.getResponse() as {error: {code: string; message: string; details?: {reason: string}}};
  if (response.error.code !== 'TQL_INVALID') throw error;
  return {message:response.error.message, reason:response.error.details?.reason};
}

export function predicates(node?: Expression): Predicate[] {
  if (!node) return [];
  if (node.kind === 'predicate') return [node];
  if (node.kind === 'not') return predicates(node.child);
  return node.children.flatMap(predicates);
}

export function rewriteTokens(query: string, changes: readonly {token: Token; value: string}[]) {
  for (const {token,value} of [...changes].sort((a,b) => b.token.offset - a.token.offset)) {
    query = query.slice(0, token.offset) + value + query.slice(tokenEnd(query, token));
  }
  return query;
}

export function predicateSpan(query: string, predicate: Predicate) {
  const first = predicate.values[0];
  const last = predicate.values.at(-1);
  let end = last ? operandEnd(query, last) : tokenEnd(query, predicate.field);
  if (first && /\(\s*$/.test(query.slice(0, first.token.offset)) && !first.args) end = query.indexOf(')', end) + 1;
  else if (first && /\(\s*$/.test(query.slice(0, first.token.offset)) && first.args && /^\s*\)/.test(query.slice(end)))
    end = query.indexOf(')', end) + 1;
  return {start: predicate.field.offset, end};
}
