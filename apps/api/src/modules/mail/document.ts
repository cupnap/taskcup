import { documentPanelLabel, localDate, mentionKey, type PanelType, type RenderContext, type RichDocument } from '@taskcup/shared';

export type MailDocument = {document: RichDocument; context: RenderContext & {origin?: string}};

type Node = {type: string; text?: string; attrs?: Record<string, unknown>; content?: Node[]; marks?: unknown[]};
type Clip = {nodes: Node[]; left: number; cut: boolean};

const characters = (value: string) => Array.from(value).length;
const fileLabel = (id: unknown, context: RenderContext) => 2 + characters((typeof id === 'string' && context.media?.(id)?.name) || '…');

function own(node: Node, context: RenderContext): number {
  const attrs = node.attrs ?? {};
  switch (node.type) {
    case 'text': return characters(node.text ?? '');
    case 'hardBreak': return 1;
    case 'mention': return 1 + characters((typeof attrs.id === 'string' && context.mentionName?.(mentionKey({id: attrs.id, kind: attrs.kind === 'team' ? 'team' : undefined}))) || '…');
    case 'emoji': return characters(typeof attrs.text === 'string' ? attrs.text : typeof attrs.shortName === 'string' ? attrs.shortName : '');
    case 'date': return typeof attrs.timestamp === 'string' ? characters(localDate(attrs.timestamp, context.language, context.formatDate)) : 0;
    case 'status': return typeof attrs.text === 'string' ? characters(attrs.text) : 0;
    case 'media': case 'mediaInline': return fileLabel(attrs.id, context);
    case 'taskItem': return 2;
    case 'panel': return characters(documentPanelLabel(attrs.panelType as PanelType, context) ?? '');
    case 'expand': return 2 + characters(typeof attrs.title === 'string' ? attrs.title : '');
    default: return 0;
  }
}

function weight(node: Node, context: RenderContext): number {
  return own(node, context) + (node.content ?? []).reduce((sum, child) => sum + weight(child, context), 0);
}

function wordCut(text: string, limit: number) {
  const chars = Array.from(text);
  const head = chars.slice(0, limit).join('');
  const space = /\S/.test(chars[limit] ?? ' ') ? head.search(/\s\S*$/) : -1;
  return (space > 0 && head.length - space <= 24 ? head.slice(0, space) : head).trimEnd();
}

function clip(nodes: readonly Node[], budget: number, context: RenderContext): Clip {
  const kept: Node[] = [];
  let left = budget;
  for (const node of nodes) {
    const size = weight(node, context);
    if (size <= left) {
      kept.push(node);
      left -= size;
      continue;
    }
    const frame = own(node, context);
    if (node.type === 'text') {
      kept.push({...node, text: wordCut(node.text ?? '', left) + '…'});
    } else if (node.content && node.type !== 'mediaSingle' && frame < left) {
      const inner = clip(node.content, left - frame, context);
      if (inner.nodes.length) kept.push({...node, content: inner.nodes});
    }
    return {nodes: kept, left: 0, cut: true};
  }
  return {nodes: kept, left, cut: false};
}

// Cut along the document tree so the rendered HTML always closes every element.
export function clipDocument(document: RichDocument, limit: number, context: RenderContext = {}) {
  const result = clip(document.content as Node[], limit, context);
  if (!result.cut) return {document, truncated: false};
  return {document: {...document, content: result.nodes as RichDocument['content']}, truncated: true};
}
