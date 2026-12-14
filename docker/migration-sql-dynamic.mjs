import {closingDelimiter, splitSql, sqlName, symbol} from './migration-sql-tokens.mjs';

export const dynamicName = '__taskcup_dynamic_sql__';
export const rawDynamic = '__taskcup_unresolved_sql__';

const isString = token => ['body', 'string'].includes(token?.kind);
const quoteIdentifier = value => '"' + value.replaceAll('"', '""') + '"';
const quoteLiteral = value => "'" + value.replaceAll("'", "''") + "'";

function format(template, args) {
  let next = 0;
  return template.replace(/%%|%(?:([1-9]\d*)\$)?(?:-?\d+)?([ILs])/g, (match, position, type) => {
    if (match === '%%') return '%';
    if (position) next = Number(position) - 1;
    const value = args[next++];
    if (type === 'I') return quoteIdentifier(value ?? dynamicName);
    if (type === 'L') return quoteLiteral(value ?? dynamicName);
    return value ?? rawDynamic;
  });
}

function stringArgument(tokens, constants) {
  if (tokens.length === 1 && tokens[0]?.kind === 'number') return tokens[0].value;
  const result = dynamicSql(tokens, constants);
  return result.includes(dynamicName) || result.includes(rawDynamic) ? undefined : result;
}

// Evaluate the static part of an EXECUTE string. Unresolved expressions stay
// visible so a variable destination cannot turn a mass write into a no-op.
export function dynamicSql(tokens, constants) {
  if (symbol(tokens, 0, '(') && closingDelimiter(tokens, 0) === tokens.length - 1)
    return dynamicSql(tokens.slice(1, -1), constants);
  if (tokens.length === 1 && isString(tokens[0])) return tokens[0].value;
  if (tokens.length === 1 && tokens[0]?.kind === 'word') return constants.get(tokens[0].value) ?? rawDynamic;
  const concatenated = splitSql(tokens, '||');
  if (concatenated.length > 1) return concatenated.map(part => dynamicSql(part, constants)).join('');
  const call = sqlName(tokens, 0);
  if (!call || !symbol(tokens, call.end, '(') || closingDelimiter(tokens, call.end) !== tokens.length - 1)
    return rawDynamic;
  const args = splitSql(tokens.slice(call.end + 1, -1), ',').map(part => stringArgument(part, constants));
  const [first, ...rest] = args;
  if (call.name === 'format') return first === undefined ? rawDynamic : format(first, rest);
  if (call.name === 'quote_ident') return quoteIdentifier(first ?? dynamicName);
  if (call.name === 'quote_literal' || call.name === 'quote_nullable') return quoteLiteral(first ?? dynamicName);
  return rawDynamic;
}
