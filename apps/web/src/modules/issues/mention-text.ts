import { mentionKey, mentionRanges, mentionToken, type IssueMention } from '@taskcup/shared';

type EditableMention = ReturnType<typeof mentionRanges>[number] & {
  visibleStart: number;
  visibleEnd: number;
};

export type MentionText = {
  source: string;
  visible: string;
  mentions: EditableMention[];
};

export function mentionText(
  source: string, labels: ReadonlyMap<string, IssueMention>, unavailable: {person: string; team: string},
): MentionText {
  let visible = '';
  let previousEnd = 0;
  const mentions = mentionRanges(source).map((range) => {
    visible += source.slice(previousEnd, range.start);
    const visibleStart = visible.length;
    visible += '@' + (labels.get(mentionKey(range))?.name ?? unavailable[range.kind ?? 'person']);
    previousEnd = range.end;
    return {...range, visibleStart, visibleEnd: visible.length};
  });
  return {source, visible: visible + source.slice(previousEnd), mentions};
}

function boundary(model: MentionText, offset: number) {
  let sourceOffset = offset;
  for (const mention of model.mentions) {
    if (offset <= mention.visibleStart) break;
    if (offset < mention.visibleEnd) return {sourceOffset, mention};
    sourceOffset += mention.end - mention.start - (mention.visibleEnd - mention.visibleStart);
  }
  return {sourceOffset};
}

export function replaceMentionText(model: MentionText, start: number, end: number, value: string) {
  const left = boundary(model, start);
  const right = boundary(model, end);
  const prefix = left.mention
    ? model.source.slice(0, left.mention.start) + model.visible.slice(left.mention.visibleStart, start)
    : model.source.slice(0, left.sourceOffset);
  const suffix = right.mention
    ? model.visible.slice(end, right.mention.visibleEnd) + model.source.slice(right.mention.end)
    : model.source.slice(right.sourceOffset);
  return prefix + value + suffix;
}

export function editMentionText(model: MentionText, value: string, caret: number) {
  const before = model.visible;
  let start = 0;
  const prefixLimit = Math.min(caret, value.length, before.length);
  while (start < prefixLimit && before[start] === value[start]) start++;
  let tail = 0;
  const suffixLimit = Math.min(value.length - caret, before.length - start);
  while (tail < suffixLimit && before[before.length - tail - 1] === value[value.length - tail - 1]) tail++;
  return replaceMentionText(model, start, before.length - tail, value.slice(start, value.length - tail));
}

const username = /(?:^|[^\p{L}\p{M}\p{N}_@])@([\p{L}\p{M}\p{N}_.-]*(?: [\p{L}\p{M}\p{N}_.-]*){0,2})$/u;
const wordEnd = /^[\p{L}\p{M}\p{N}_.-]*/u;
const probe = mentionToken('00000000-0000-4000-8000-000000000000');

export function pendingMention(model: MentionText, caret: number | null) {
  if (caret === null) return;
  const match = model.visible.slice(0, caret).match(username);
  if (!match) return;
  const query = match[1]!;
  if (query.length > 120) return;
  const start = caret - query.length - 1;
  const end = caret + (model.visible.slice(caret).match(wordEnd)?.[0].length ?? 0);
  if (model.mentions.some((mention) => mention.visibleStart < end && mention.visibleEnd > start)) return;
  const {sourceOffset} = boundary(model, start);
  const sample = replaceMentionText(model, start, end, probe);
  if (!mentionRanges(sample).some((mention) => mention.start === sourceOffset)) return;
  return {start, end, query: query.trim()};
}
