import type { DocBlock, DocInline, DocTaskList, RenderContext, RichDocument } from './model';
import { mentionKey } from '../notification/mentions';
import { isoDate, nodes } from './walk';

export function inlineText(content: DocInline[] | undefined, context: RenderContext = {}) {
  let out = '';
  for (const node of content ?? []) {
    switch (node.type) {
      case 'text': out += node.text; break;
      case 'hardBreak': out += '\n'; break;
      case 'mention': out += '@' + (context.mentionName?.(mentionKey(node.attrs)) ?? '…'); break;
      case 'emoji': out += node.attrs.text ?? node.attrs.shortName; break;
      case 'date': {
        const day = isoDate(node.attrs.timestamp);
        out += day && context.formatDate ? context.formatDate(day) : day;
        break;
      }
      case 'status': out += node.attrs.text; break;
      case 'mediaInline': out += context.media?.(node.attrs.id)?.name ?? ''; break;
    }
  }
  return out;
}

const indent = (lines: string[], prefix: string) => lines.map((line) => prefix + line);

function itemLines(blocks: DocBlock[], marker: string, context: RenderContext) {
  const lines = blocksText(blocks, context);
  const pad = ' '.repeat(marker.length);
  return lines.map((line, index) => (index ? pad : marker) + line);
}

function taskLines(list: DocTaskList, context: RenderContext): string[] {
  return list.content.flatMap((item) => item.type === 'taskList'
    ? indent(taskLines(item, context), '  ')
    : [(item.attrs.state === 'DONE' ? '☑ ' : '☐ ') + inlineText(item.content, context)]);
}

function blockText(block: DocBlock, context: RenderContext): string[] {
  switch (block.type) {
    case 'paragraph': case 'heading': return inlineText(block.content, context).split('\n');
    case 'bulletList': return block.content.flatMap((item) => itemLines(item.content, '• ', context));
    case 'orderedList': {
      const start = block.attrs?.order ?? 1;
      return block.content.flatMap((item, index) => itemLines(item.content, start + index + '. ', context));
    }
    case 'taskList': return taskLines(block, context);
    case 'codeBlock': return (block.content ?? []).map((text) => text.text).join('').split('\n');
    case 'rule': return [];
    case 'blockquote': case 'panel': return blocksText(block.content, context);
    case 'expand': return [...(block.attrs?.title ? [block.attrs.title] : []), ...blocksText(block.content, context)];
    case 'table': return block.content.map((row) => row.content
      .map((cell) => blocksText(cell.content, context).join(' ').trim()).join(' | '));
    case 'mediaSingle': {
      const name = context.media?.(block.content[0].attrs.id)?.name;
      return name ? [name] : [];
    }
  }
}

function blocksText(blocks: DocBlock[], context: RenderContext) {
  return blocks.flatMap((block) => blockText(block, context));
}

export function documentToText(doc: RichDocument, context: RenderContext = {}) {
  return blocksText(doc.content, context).join('\n').trim();
}

export type DocumentTask = {localId: string; state: 'TODO' | 'DONE'; text: string; assigneeIds: string[]; dueDate: string | null};

export function documentReferences(doc: RichDocument) {
  const mentionIds = new Set<string>();
  const teamIds = new Set<string>();
  const mediaIds = new Set<string>();
  const tasks: DocumentTask[] = [];
  for (const node of nodes(doc)) {
    if (node.type === 'mention') (node.attrs!.kind === 'team' ? teamIds : mentionIds).add(node.attrs!.id as string);
    if (node.type === 'media' || node.type === 'mediaInline') mediaIds.add(node.attrs!.id as string);
    if (node.type !== 'taskItem') continue;
    const content = (node.content ?? []) as DocInline[];
    const assignees = [...new Set(content.flatMap((child) => child.type === 'mention' && !child.attrs.kind ? [child.attrs.id] : []))];
    const date = content.find((child) => child.type === 'date');
    tasks.push({
      localId: node.attrs!.localId as string, state: node.attrs!.state as 'TODO' | 'DONE',
      text: inlineText(content).replace(/\s+/g, ' ').trim(), assigneeIds: assignees,
      dueDate: date?.type === 'date' ? isoDate(date.attrs.timestamp) || null : null,
    });
  }
  return {mentionIds: [...mentionIds], teamIds: [...teamIds], mediaIds: [...mediaIds], tasks};
}
