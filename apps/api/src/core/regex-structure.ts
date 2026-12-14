type Shape = {hasRepeat: boolean; startsRepeated: boolean; endsRepeated: boolean; nullable: boolean};
const empty: Shape = {hasRepeat: false, startsRepeated: false, endsRepeated: false, nullable: true};
const literal: Shape = {...empty, nullable: false};

function classEnd(pattern: string, start: number) {
  let index = start + (pattern[start + 1] === '^' ? 2 : 1);
  if (pattern[index] === ']') index++;
  for (; index < pattern.length; index++) {
    const character = pattern[index];
    const delimiter = pattern[index + 1];
    if (character === ']') return index;
    if (character === '\\') index++;
    else if (character === '[' && (delimiter === ':' || delimiter === '=' || delimiter === '.')) {
      const end = pattern.indexOf(delimiter + ']', index + 2);
      if (end !== -1) index = end + 1;
    }
  }
  return pattern.length;
}

// Shared by workflow validators and DLP rules. This examines the structure only. PostgreSQL checks the syntax and bounds
// the actual match, including patterns that use large finite repetitions.
export function safeRegexStructure(pattern: string) {
  if (pattern.length > 256 || pattern.startsWith('***')) return false;
  const options = /^\(\?([a-z]+)\)/.exec(pattern);
  // Basic and expanded modes change how parentheses, whitespace or comments are interpreted.
  if (options?.[1] && /[bx]/.test(options[1])) return false;
  let index = options?.[0].length ?? 0;
  let safe = true;

  function alternatives(): Shape {
    let result: Shape | undefined;
    do {
      if (result) index++;
      const sequence = concatenation();
      result = result ? {
        hasRepeat: result.hasRepeat || sequence.hasRepeat,
        startsRepeated: result.startsRepeated || sequence.startsRepeated,
        endsRepeated: result.endsRepeated || sequence.endsRepeated,
        nullable: result.nullable || sequence.nullable,
      } : sequence;
    } while (pattern[index] === '|');
    return result;
  }

  function concatenation() {
    let result = empty;
    while (index < pattern.length && pattern[index] !== ')' && pattern[index] !== '|') {
      const next = atom();
      if (result.endsRepeated && next.startsRepeated) safe = false;
      result = {
        hasRepeat: result.hasRepeat || next.hasRepeat,
        startsRepeated: result.startsRepeated || result.nullable && next.startsRepeated,
        endsRepeated: next.endsRepeated || next.nullable && result.endsRepeated,
        nullable: result.nullable && next.nullable,
      };
    }
    return result;
  }

  function atom(): Shape {
    const character = pattern[index++];
    let value = literal;
    if (character === '\\') {
      if (/^[1-9kg]$/.test(pattern[index] ?? '')) safe = false;
      index++;
    } else if (character === '[') {
      index = classEnd(pattern, index - 1) + 1;
    } else if (character === '(') {
      const prefix = /^\?(?::|[=!]|<[=!])/.exec(pattern.slice(index));
      index += prefix?.[0].length ?? 0;
      value = alternatives();
      if (pattern[index] === ')') index++;
    } else if (character === '^' || character === '$') {
      value = empty;
    }
    const quantifier = /^(?:[+*?]|\{\d+(?:,\d*)?\})/.exec(pattern.slice(index))?.[0];
    if (!quantifier) return value;
    index += quantifier.length;
    if (pattern[index] === '?') index++;
    const unbounded = quantifier === '+' || quantifier === '*' || quantifier.endsWith(',}');
    if (unbounded && value.hasRepeat) safe = false;
    return {
      hasRepeat: value.hasRepeat || unbounded,
      startsRepeated: value.startsRepeated || unbounded,
      endsRepeated: value.endsRepeated || unbounded,
      nullable: value.nullable || quantifier === '?' || quantifier === '*' || quantifier.startsWith('{0'),
    };
  }

  // A malformed trailing group is still compiled by PostgreSQL.
  alternatives();
  return safe;
}
