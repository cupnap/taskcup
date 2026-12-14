const word = /[a-z_\u0080-\uFFFF][a-z0-9_$\u0080-\uFFFF]*/iy;
const number = /[0-9]+(?:\.[0-9]+)?(?:e[+-]?[0-9]+)?/iy;
const dollarQuote = /\$(?:[a-z_\u0080-\uFFFF][a-z0-9_\u0080-\uFFFF]*)?\$/iy;
const spaces = /\s+/y;

function at(pattern, sql, index) {
  pattern.lastIndex = index;
  return pattern.exec(sql)?.[0];
}

function escapeSequence(sql, start) {
  const letter = sql[start];
  const rest = sql.slice(start + 1);
  const hex = letter === 'x' ? /^[a-f0-9]{1,2}/i.exec(rest)?.[0]
    : letter === 'u' ? /^[a-f0-9]{4}/i.exec(rest)?.[0]
    : letter === 'U' ? /^[a-f0-9]{8}/i.exec(rest)?.[0] : undefined;
  if (hex) {
    const point = Number.parseInt(hex,16);
    if (point <= 0x10ffff) return {value:String.fromCodePoint(point), end:start + hex.length};
  }
  const octal = /^[0-7]{1,3}/.exec(sql.slice(start))?.[0];
  if (octal) return {value:String.fromCharCode(Number.parseInt(octal,8)), end:start + octal.length - 1};
  return {value:({n:'\n',r:'\r',t:'\t',b:'\b',f:'\f'})[letter] ?? letter ?? '', end:start};
}

function quoted(sql, index, quote, escape) {
  let value = '';
  for (let cursor = index + 1; cursor < sql.length; cursor++) {
    const letter = sql[cursor];
    if (letter === quote) {
      if (sql[cursor + 1] !== quote) return {value, end: cursor + 1};
      cursor++;
    } else if (escape && letter === '\\') {
      const escaped = escapeSequence(sql,cursor + 1);
      value += escaped.value;
      cursor = escaped.end;
      continue;
    }
    value += letter;
  }
  return {value, end: sql.length};
}

function endComment(sql, start) {
  let level = 1;
  let index = start + 2;
  while (index < sql.length && level) {
    const pair = sql.slice(index, index + 2);
    if (pair === '/*' || pair === '*/') {
      level += pair === '/*' ? 1 : -1;
      index += 2;
    } else index++;
  }
  return index;
}

// Keep literals as opaque tokens. Executable string bodies are tokenized again
// only when a migration actually calls the function or executes the string.
export function sqlTokens(sql, firstLine = 1) {
  const tokens = [];
  let line = firstLine;
  let index = 0;
  function advance(end) {
    line += (sql.slice(index, end).match(/\n/g) ?? []).length;
    index = end;
  }
  function add(kind, value, end) {
    tokens.push({kind, value, line});
    advance(end);
  }
  while (index < sql.length) {
    const space = at(spaces, sql, index);
    const pair = sql.slice(index, index + 2);
    if (space) advance(index + space.length);
    else if (pair === '--') {
      const end = sql.indexOf('\n', index);
      advance(end < 0 ? sql.length : end);
    } else if (pair === '/*') advance(endComment(sql, index));
    else if (/^u&"$/i.test(sql.slice(index,index + 3))) {
      const {value, end} = quoted(sql,index + 2,'"',false);
      const custom = /^\s+UESCAPE\s+'([^'])'/i.exec(sql.slice(end));
      const escape = custom?.[1] ?? '\\';
      const hex = /^(?:\+([a-f0-9]{6})|([a-f0-9]{4}))/i;
      let decoded = '';
      for (let cursor = 0; cursor < value.length; cursor++) {
        const code = value[cursor] === escape && hex.exec(value.slice(cursor + 1));
        if (code) {
          const point = Number.parseInt(code[1] ?? code[2],16);
          decoded += point <= 0x10ffff ? String.fromCodePoint(point) : value[cursor];
          cursor += code[0].length;
        } else {
          decoded += value[cursor];
          if (value[cursor] === escape && value[cursor + 1] === escape) cursor++;
        }
      }
      add('identifier',decoded,end + (custom?.[0].length ?? 0));
    }
    else if (sql[index] === '"' || sql[index] === "'" || /^e'$/i.test(pair)) {
      const escape = /^e'$/i.test(pair);
      const quote = sql[index + Number(escape)];
      const {value, end} = quoted(sql, index + Number(escape), quote, escape);
      add(quote === '"' ? 'identifier' : 'string', value, end);
    } else {
      const tag = at(dollarQuote, sql, index);
      const identifier = at(word, sql, index);
      const numeral = at(number, sql, index);
      if (tag) {
        const start = index + tag.length;
        const end = sql.indexOf(tag, start);
        add('body', sql.slice(start, end < 0 ? sql.length : end), end < 0 ? sql.length : end + tag.length);
      } else if (identifier) add('word', identifier.toLowerCase(), index + identifier.length);
      else if (numeral) add('number', numeral, index + numeral.length);
      else if (['::', ':=', '||', '=>'].includes(pair)) add('symbol', pair, index + 2);
      else add('symbol', sql[index], index + 1);
    }
  }
  return tokens;
}

export function hasWords(tokens, at, words) {
  return words.split(' ').every((word, offset) =>
    tokens[at + offset]?.value === word && tokens[at + offset]?.kind === 'word');
}

export function symbol(tokens, at, value) {
  return tokens[at]?.kind === 'symbol' && tokens[at].value === value;
}

export function isIdentifier(token) {
  return token?.kind === 'word' || token?.kind === 'identifier';
}

export function sqlName(tokens, start) {
  if (!isIdentifier(tokens[start])) return undefined;
  const parts = [tokens[start].value];
  let end = start + 1;
  while (symbol(tokens, end, '.') && isIdentifier(tokens[end + 1])) {
    parts.push(tokens[end + 1].value);
    end += 2;
  }
  return {parts, name: parts.at(-1), key: JSON.stringify(parts.length === 1 ? ['public', ...parts] : parts), end};
}

export function closingDelimiter(tokens, start) {
  const open = tokens[start].value;
  const close = open === '[' ? ']' : ')';
  let depth = 1;
  for (let index = start + 1; index < tokens.length; index++) {
    if (symbol(tokens,index,open)) depth++;
    if (symbol(tokens,index,close) && --depth === 0) return index;
  }
  return tokens.length;
}

export function splitSql(tokens, delimiter) {
  const parts = [];
  let start = 0;
  let atomic = false;
  let cases = 0;
  for (let index = 0; index < tokens.length; index++) {
    if (symbol(tokens,index,'(') || symbol(tokens,index,'[')) index = closingDelimiter(tokens,index);
    else if (hasWords(tokens, index, 'begin atomic')) atomic = true;
    else if (atomic && hasWords(tokens, index, 'case')) cases++;
    else if (atomic && hasWords(tokens, index, 'end')) {
      if (cases) cases--;
      else atomic = false;
    } else if (!atomic && symbol(tokens, index, delimiter)) {
      if (start < index) parts.push(tokens.slice(start, index));
      start = index + 1;
    }
  }
  if (start < tokens.length) parts.push(tokens.slice(start));
  return parts;
}
