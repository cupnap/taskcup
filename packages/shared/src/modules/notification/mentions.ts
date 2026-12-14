import { fromMarkdown } from 'mdast-util-from-markdown';

type RootContent = ReturnType<typeof fromMarkdown>['children'][number];

const mentionPattern = /@\[(team:)?([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\]/gi;
type MentionReference = {id: string; kind?: 'team'};
type MentionRange = MentionReference & {start: number; end: number};
export type IssueMention = MentionReference & {name: string};

export const mentionKey = ({id, kind}: MentionReference) => kind === 'team' ? 'team:' + id : id;
export const mentionToken = (id: string, kind?: 'team') => '@[' + mentionKey({id,kind}) + ']';

export function mentionRanges(text: string): MentionRange[] {
  if (!text.includes('@[')) return [];
  const ranges: MentionRange[] = [];
  const stack: RootContent[] = fromMarkdown(text).children.slice().reverse();
  while (stack.length) {
    const node = stack.pop()!;
    if (node.type === 'link' || node.type === 'linkReference') continue;
    if ('children' in node) {
      for (let index = node.children.length - 1; index >= 0; index--) stack.push(node.children[index]!);
      continue;
    }
    if (node.type !== 'text' || !node.position) continue;
    const {start, end} = node.position;
    const source = text.slice(start.offset, end.offset);
    for (const match of source.matchAll(mentionPattern)) {
      let escapes = 0;
      while (source[match.index - escapes - 1] === '\\') escapes++;
      if (escapes % 2) continue;
      const offset = start.offset! + match.index;
      ranges.push({
        id: match[2]!.toLowerCase(),
        ...(match[1] && {kind:'team'}),
        start: offset, end: offset + match[0].length,
      });
    }
  }
  return ranges;
}

export function addedMentionIds(text: string, previous = '') {
  return addedMentionReferences(text, previous).filter(({kind}) => !kind).map(({id}) => id);
}

export function addedMentionReferences(text: string, previous = '') {
  const seen = new Set(mentionRanges(previous).map(mentionKey));
  const references: MentionReference[] = [];
  for (const {id,kind} of mentionRanges(text)) {
    const key = mentionKey({id,kind});
    if (seen.has(key)) continue;
    seen.add(key);
    references.push(kind ? {id,kind} : {id});
  }
  return references;
}
