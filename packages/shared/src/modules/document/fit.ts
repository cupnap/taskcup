import { documentLimits, type DocBlock, type DocInline, type DocListItem, type DocTableCell } from './model';

type Leaf = Extract<DocBlock, {type: 'paragraph' | 'heading' | 'codeBlock' | 'rule' | 'mediaSingle' | 'taskList'}>;
export type LooseItem = {type: 'listItem'; content: Loose[]};
export type LooseCell = {type: 'tableCell' | 'tableHeader'; attrs?: DocTableCell['attrs']; content: Loose[]};
export type Loose =
  | Leaf
  | {type: 'blockquote'; content: Loose[]}
  | {type: 'panel'; attrs: Extract<DocBlock, {type: 'panel'}>['attrs']; content: Loose[]}
  | {type: 'expand'; attrs?: {title?: string}; content: Loose[]}
  | {type: 'bulletList'; content: LooseItem[]}
  | {type: 'orderedList'; attrs?: {order?: number}; content: LooseItem[]}
  | {type: 'table'; attrs?: Extract<DocBlock, {type: 'table'}>['attrs']; content: {type: 'tableRow'; content: LooseCell[]}[]};

type Container = 'doc' | 'blockquote' | 'listItem' | 'panel' | 'expand' | 'tableCell';
type Flags = {inTable: boolean; inExpand: boolean};

const nested = ['paragraph', 'bulletList', 'orderedList', 'taskList', 'codeBlock', 'mediaSingle'];
const rich = [...nested, 'heading', 'blockquote', 'rule', 'panel'];
const allowed: Record<Container, Set<string>> = {
  doc: new Set([...rich, 'expand', 'table']),
  blockquote: new Set([...nested, 'heading']),
  listItem: new Set(nested),
  panel: new Set([...nested, 'heading', 'blockquote', 'rule']),
  expand: new Set([...rich, 'table']),
  tableCell: new Set([...rich, 'expand']),
};
const room: Record<string, number> = {blockquote: 2, panel: 2, expand: 2, bulletList: 3, orderedList: 3, table: 4};
const listStarts = new Set(['paragraph', 'codeBlock', 'mediaSingle']);
const paragraph = (content?: DocInline[]): DocBlock => content?.length ? {type: 'paragraph', content} : {type: 'paragraph'};

function fits(block: Loose, container: Container, depth: number, flags: Flags) {
  if (!allowed[container].has(block.type)) return false;
  if (block.type === 'table' && flags.inTable) return false;
  if (block.type === 'expand' && flags.inExpand) return false;
  return documentLimits.maxDepth - depth >= (room[block.type] ?? 1);
}

function lifted(block: Loose): Loose[] {
  switch (block.type) {
    case 'blockquote': case 'panel': return block.content;
    case 'expand': return block.attrs?.title ? [paragraph([{type: 'text', text: block.attrs.title, marks: [{type: 'strong'}]}]), ...block.content] : block.content;
    case 'bulletList': case 'orderedList': return block.content.flatMap((item) => item.content);
    case 'table': return block.content.flatMap((row) => row.content.flatMap((cell) => cell.content));
    case 'heading': return [paragraph(block.content)];
    default: return [];
  }
}

function filled(blocks: DocBlock[]) {
  return blocks.length ? blocks : [paragraph()];
}

// Places loosely built blocks into the schema: content the container cannot hold is lifted into it, never dropped.
export function fitBlocks(blocks: Loose[], container: Container = 'doc', depth = 1, flags: Flags = {inTable: false, inExpand: false}): DocBlock[] {
  const out: DocBlock[] = [];
  const stack = [...blocks].reverse();
  while (stack.length) {
    const block = stack.pop()!;
    if (!fits(block, container, depth, flags)) {
      const inner = lifted(block);
      for (let index = inner.length - 1; index >= 0; index--) stack.push(inner[index]!);
      continue;
    }
    switch (block.type) {
      case 'blockquote':
        out.push({type: 'blockquote', content: filled(fitBlocks(block.content, 'blockquote', depth + 1, flags))});
        break;
      case 'panel':
        out.push({type: 'panel', attrs: block.attrs, content: filled(fitBlocks(block.content, 'panel', depth + 1, flags))});
        break;
      case 'expand':
        out.push({...block, content: filled(fitBlocks(block.content, 'expand', depth + 1, {...flags, inExpand: true}))} as DocBlock);
        break;
      case 'bulletList': case 'orderedList': {
        const content = block.content.map((item) => listItem(item, depth + 2, flags));
        if (content.length) out.push({...block, content} as DocBlock);
        break;
      }
      case 'table': {
        const inner = {...flags, inTable: true};
        const rows = block.content.filter((row) => row.content.length).map((row) => ({type: 'tableRow' as const, content: row.content.map((cell) => ({
          ...cell, content: filled(fitBlocks(cell.content, 'tableCell', depth + 3, inner)),
        }) as DocTableCell)}));
        if (rows.length) out.push({...block, content: rows});
        break;
      }
      default: out.push(block);
    }
  }
  return out;
}

function listItem(item: LooseItem, depth: number, flags: Flags): DocListItem {
  const content = fitBlocks(item.content, 'listItem', depth, flags);
  if (!content[0] || !listStarts.has(content[0].type)) content.unshift(paragraph());
  return {type: 'listItem', content};
}
