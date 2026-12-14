import {matchQueryFieldPath, type TqlReason} from '@taskcup/shared';
import { invalid } from './errors';

export type Token = { kind: 'word' | 'string' | 'symbol' | 'end'; text: string; offset: number };
export type Operand = { token: Token; args?: Token[] };
export type HistoryQualifiers = {
  after?: Operand;
  before?: Operand;
  by?: Operand[];
  during?: [Operand, Operand];
  on?: Operand;
};
export type Comparison =
  | '='
  | '!='
  | '>'
  | '>='
  | '<'
  | '<='
  | '~'
  | '!~'
  | 'IN'
  | 'NOT IN'
  | 'IS EMPTY'
  | 'IS NOT EMPTY'
  | 'WAS'
  | 'CHANGED';
type Predicate = {
  kind: 'predicate';
  field: Token;
  operator: Comparison;
  values: Operand[];
  history?: HistoryQualifiers;
  historyNegated?: boolean;
  historyList?: boolean;
  changedFrom?: Operand;
  changedTo?: Operand;
};
export type Expression =
  | Predicate
  | { kind: 'not'; child: Expression }
  | { kind: 'and' | 'or'; children: Expression[] };
export type QueryAst = {
  orderOffset: number;
  where?: Expression;
  order: { field: Token; direction: 'asc' | 'desc'; nulls: 'first' | 'last' }[];
};

function tokenize(source: string) {
  if (source.length > 8192) invalid(source, 8192, 'tooLong');
  const result: Token[] = [];
  const word = /[\p{L}\p{N}_@.:+-]+(?:\[[\p{L}\p{N}_-]+\](?:\.[\p{L}\p{N}_-]+)?)?/uy;
  let index = 0;
  while (index < source.length) {
    const offset = index;
    const ch = source[index++]!;
    if (/\s/u.test(ch)) continue;
    if (result.length >= 512) invalid(source, offset, 'tokens');
    if (ch === '"' || ch === "'") {
      let value = '';
      while (index < source.length && source[index] !== ch) {
        if (source[index] === '\\') {
          index++;
          const escaped = source[index];
          if (escaped === 'n' || escaped === 't' || escaped === 'r') {
            value += { n: '\n', t: '\t', r: '\r' }[escaped];
            index++;
            continue;
          }
          if (!escaped || !['"', "'", '\\'].includes(escaped))
            invalid(source, index - 1, 'escape');
        }
        if (source[index] === '\0') invalid(source, index, 'character');
        value += source[index++]!;
      }
      if (index === source.length) invalid(source, offset, 'closingQuote');
      index++;
      result.push({ kind: 'string', text: value, offset });
    } else {
      word.lastIndex = offset;
      const match = matchQueryFieldPath(source, offset) ?? word.exec(source);
      if (match) {
        index = offset + match[0].length;
        result.push({ kind: 'word', text: match[0], offset });
      } else {
        const pair = source.slice(offset, offset + 2);
        const text = ['!=', '>=', '<=', '!~'].includes(pair) ? pair : ch;
        if (!['(', ')', ',', '=', '!=', '>', '>=', '<', '<=', '~', '!~'].includes(text))
          invalid(source, offset, 'character');
        index = offset + text.length;
        result.push({ kind: 'symbol', text, offset });
      }
    }
  }
  result.push({ kind: 'end', text: '', offset: index });
  return result;
}

export function parseTql(source: string): QueryAst {
  const tokens = tokenize(source);
  let index = 0;
  let conditions = 0;
  let historyConditions = 0;
  const peek = () => tokens[index]!;
  const fail = (reason: TqlReason, value?: string): never => invalid(source, peek().offset, reason, value);
  const is = (word: string) => peek().kind !== 'string' && peek().text.toUpperCase() === word;
  const take = (word: string) => {
    if (!is(word)) return false;
    index++;
    return true;
  };
  const expect = (word: string) => {
    if (!take(word)) fail('expected', word);
  };
  function scalar(): Token {
    if (peek().kind !== 'string' && peek().kind !== 'word') fail('value');
    return tokens[index++]!;
  }
  function field(): Token {
    if (peek().kind !== 'string' && peek().kind !== 'word') fail('field');
    return tokens[index++]!;
  }
  function operand(): Operand {
    const token = scalar();
    if (token.kind === 'string' || !take('(')) return { token };
    const args: Token[] = [];
    if (!take(')')) {
      do {
        args.push(scalar());
      } while (take(','));
      expect(')');
    }
    return { token, args };
  }
  function list() {
    const values: Operand[] = [];
    expect('(');
    do {
      if (values.length >= 64) fail('listLimit');
      values.push(operand());
    } while (take(','));
    expect(')');
    return values;
  }
  function history(name: Token, operator: 'WAS' | 'CHANGED'): Predicate {
    if (++historyConditions > 4) invalid(source, name.offset, 'historyLimit');
    const historyNegated = operator === 'WAS' && take('NOT');
    const historyList = operator === 'WAS' && take('IN');
    const values = historyList ? list() : operator === 'WAS' ? [operand()] : [];
    const qualifiers: HistoryQualifiers = {};
    let changedFrom: Operand | undefined;
    let changedTo: Operand | undefined;
    for (;;) {
      if (!qualifiers.after && take('AFTER')) qualifiers.after = operand();
      else if (!qualifiers.before && take('BEFORE')) qualifiers.before = operand();
      else if (!qualifiers.on && take('ON')) qualifiers.on = operand();
      else if (!qualifiers.by && take('BY')) qualifiers.by = is('(') ? list() : [operand()];
      else if (!qualifiers.during && take('DURING')) {
        expect('(');
        const start = operand();
        expect(',');
        const end = operand();
        expect(')');
        qualifiers.during = [start, end];
      } else if (operator === 'CHANGED' && !changedFrom && take('FROM')) changedFrom = operand();
      else if (operator === 'CHANGED' && !changedTo && take('TO')) changedTo = operand();
      else break;
    }
    return {kind: 'predicate', field: name, operator, values, changedFrom, changedTo, historyNegated, historyList,
      ...(Object.keys(qualifiers).length && {history: qualifiers})};
  }
  function predicate(): Predicate {
    if (++conditions > 32) fail('conditions');
    const name = field();
    let operator: Comparison;
    if (take('IS')) {
      operator = take('NOT') ? 'IS NOT EMPTY' : 'IS EMPTY';
      expect('EMPTY');
      return { kind: 'predicate', field: name, operator, values: [] };
    }
    if (take('WAS')) return history(name, 'WAS');
    if (take('CHANGED')) return history(name, 'CHANGED');
    if (take('NOT')) {
      expect('IN');
      operator = 'NOT IN';
    } else {
      const allowed = ['IN', '=', '!=', '>', '>=', '<', '<=', '~', '!~'] as const;
      operator = allowed.find(is) ?? fail('operator');
      index++;
    }
    const values: Operand[] = [];
    if ((operator === 'IN' || operator === 'NOT IN') && take('(')) {
      do {
        if (values.length >= 64) fail('listLimit');
        values.push(operand());
      } while (take(','));
      expect(')');
    } else {
      const value = operand();
      if ((operator === 'IN' || operator === 'NOT IN') && !value.args)
        invalid(source, value.token.offset, 'list');
      values.push(value);
    }
    return { kind: 'predicate', field: name, operator, values };
  }
  function atom(depth: number): Expression {
    if (depth >= 32 && (is('NOT') || is('('))) fail('depth');
    if (take('NOT')) return { kind: 'not', child: atom(depth + 1) };
    if (!take('(')) return predicate();
    const nested = or(depth + 1);
    expect(')');
    return nested;
  }
  function and(depth: number): Expression {
    const children = [atom(depth)];
    while (take('AND')) children.push(atom(depth));
    return children.length === 1 ? children[0]! : { kind: 'and', children };
  }
  function or(depth: number): Expression {
    const children = [and(depth)];
    while (take('OR')) children.push(and(depth));
    return children.length === 1 ? children[0]! : { kind: 'or', children };
  }
  const where = peek().kind === 'end' || is('ORDER') ? undefined : or(0);
  const orderOffset = peek().offset;
  const order: QueryAst['order'] = [];
  if (take('ORDER')) {
    expect('BY');
    do {
      if (order.length >= 8) fail('sortLimit');
      const name = field();
      const direction = take('DESC') ? 'desc' : 'asc';
      if (direction === 'asc') take('ASC');
      let nulls: 'first' | 'last' = 'last';
      if (take('NULLS')) {
        if (take('FIRST')) nulls = 'first';
        else expect('LAST');
      }
      order.push({ field: name, direction, nulls });
    } while (take(','));
  }
  if (peek().kind !== 'end') fail('trailing');
  return { where, order, orderOffset };
}
