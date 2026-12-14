import {agentInstructionLimit} from '@taskcup/shared';
import {AgentSecretFilter, type NamedSecrets} from './named-secrets';
import {hiddenValue, referencePattern} from './secret-scan';

type Current = NamedSecrets['current'];
type Contains = (text: string) => Promise<boolean | null>;

function asciiDigit(char: string) {
  const point = char.codePointAt(0)!;
  let zero = point;
  while (/\p{Nd}/u.test(String.fromCodePoint(zero - 1)) && point - zero < 9) zero--;
  return String((point - zero) % 10);
}

// The comparison of the guard that instructions were written for.
const fold = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\p{Cf}/gu, '')
  .replace(/ё/gu, 'е').replace(/[^\P{Nd}0-9]/gu, asciiDigit);

const clusters = new Intl.Segmenter('und', {granularity: 'grapheme'});

// Every spelling the old guard took for a value becomes a reference.
function foldedReferences(text: string, current: Current) {
  let folded = '';
  const starts: number[] = [];
  const ends: number[] = [];
  for (const {segment, index} of clusters.segment(text)) {
    const part = fold(segment);
    for (let unit = 0; unit < part.length; unit++) {
      starts.push(index);
      ends.push(index + segment.length);
    }
    folded += part;
  }
  const spans: {start: number; end: number; reference: string}[] = [];
  for (const [name, value] of Object.entries(current)) {
    const needle = fold(value);
    if (!needle) continue;
    for (let at = folded.indexOf(needle); at !== -1; at = folded.indexOf(needle, at + 1))
      spans.push({start: starts[at]!, end: ends[at + needle.length - 1]!, reference: '{{secret.' + name + '}}'});
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  let result = '';
  let cursor = 0;
  for (let index = 0; index < spans.length;) {
    const {start} = spans[index]!;
    let {end, reference} = spans[index]!;
    let next = index + 1;
    for (; next < spans.length && spans[next]!.start < end; next++) {
      if (spans[next]!.end !== end || spans[next]!.start !== start || spans[next]!.reference !== reference) reference = hiddenValue;
      end = Math.max(end, spans[next]!.end);
    }
    result += text.slice(cursor, start) + reference;
    cursor = end;
    index = next;
  }
  return result + text.slice(cursor);
}

// The smallest position in (low, high] for which the check holds; it holds at high.
async function smallest(low: number, high: number, holds: (position: number) => Promise<boolean | null>) {
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (await holds(middle)) high = middle;
    else low = middle;
  }
  return high;
}

const maxEncodedValues = 64;

// An encoded value has no position of its own: the shortest fragment that still decodes to it is hidden.
async function hideEncoded(text: string, contains: Contains): Promise<string | null> {
  let rest = text;
  let done = '';
  for (let found = 0; ; found++) {
    const any = await contains(rest);
    if (any === false) return done + rest;
    if (any === null || found === maxEncodedValues) return null;
    const end = await smallest(0, rest.length, position => contains(rest.slice(0, position)));
    const length = await smallest(0, end, size => contains(rest.slice(end - size, end)));
    if (!await contains(rest.slice(end - length, end))) return null;
    done += rest.slice(0, end - length) + hiddenValue;
    rest = rest.slice(end);
  }
}

export const oversizedInstructions = Symbol('oversizedInstructions');
type MigrationText = string | null | typeof oversizedInstructions;
export type PublicInstructions = (text: string, secrets: NamedSecrets) => MigrationText | Promise<MigrationText>;

// Legacy instructions as public text. Keep the original sealed if the result cannot be published.
export async function publicInstructions(text: string, secrets: NamedSecrets): Promise<MigrationText> {
  if (text.length > agentInstructionLimit) return oversizedInstructions;
  const filter = new AgentSecretFilter(secrets);
  const known = new Set(Object.keys(secrets.current).map(name => '{{secret.' + name + '}}'));
  const folded = text.split(referencePattern).map(piece => known.has(piece) ? piece : foldedReferences(piece, secrets.current)).join('');
  const exact = await filter.instructions(folded);
  if (exact === null) return null;
  const pieces: string[] = [];
  for (const piece of exact.split(referencePattern)) {
    const hidden = known.has(piece) ? piece : await hideEncoded(piece, async part => (await filter.containsEach([part]))[0]!);
    if (hidden === null) return null;
    pieces.push(hidden);
  }
  const result = pieces.join('');
  if (result.length > agentInstructionLimit) return oversizedInstructions;
  return await filter.contains(result) ? null : result;
}
