// Qualified fields can address a case-sensitive key and a sequence of path components.
// Keep custom field IDs on their existing lexer path.
const quoted = /"(?:[^"\\\0]|\\["'\\nrt])*"|'(?:[^'\\\0]|\\["'\\nrt])*'/.source;
const namePart = /[\p{L}\p{N}_-]+/u.source;
const keyPart = /[\p{L}\p{N}_@:+.-]+/u.source;
const segment = '(?:' + quoted + '|' + namePart + ')';
// Both expressions are composed of the fixed grammar fragments above.
// eslint-disable-next-line regex-safety/dynamic-regex
const selector = new RegExp('(' + namePart + '(?:\\.' + namePart + ')+)\\[\\s*(' +
  quoted + '|' + keyPart + ')\\s*\\]((?:\\.' + segment + ')*)', 'uy');
// eslint-disable-next-line regex-safety/dynamic-regex
const component = new RegExp('\\.(' + segment + ')', 'gu');

function decode(value: string) {
  if (value[0] !== '"' && value[0] !== "'") return value;
  return value.slice(1, -1).replace(/\\(["'\\nrt])/g, (_, char: string) =>
    char === 'n' ? '\n' : char === 'r' ? '\r' : char === 't' ? '\t' : char,
  );
}

export function matchQueryFieldPath(source: string, offset: number) {
  selector.lastIndex = offset;
  return selector.exec(source);
}

export function parseQueryFieldPath(text: string) {
  const match = matchQueryFieldPath(text, 0);
  if (match?.[0] !== text) return undefined;
  const key = decode(match[2]!);
  const path = Array.from(match[3]!.matchAll(component), (part) => decode(part[1]!));
  if (!key.length || key.length > 255 || path.length > 128 || [key, ...path].some((part) => /[\0\p{Cs}]/u.test(part)))
    return undefined;
  return {name: match[1]!.toLowerCase(), key, path};
}
