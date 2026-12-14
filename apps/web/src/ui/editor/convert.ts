import type { JSONContent } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import {
  cellColors, checkDocument, documentPalette, mentionKey, documentVersion, highlightColors, mediaLayouts, panelTypes, safeHref, statusColors, tableLayouts,
  documentTextColors, type DocBlock, type DocInline, type DocMark, type RichDocument,
} from '@taskcup/shared';
import { isCodeLanguage } from './highlight';
import { localIdPattern, newLocalId } from './ids';

export type EditorNames = {mentionName?: (id: string) => string | undefined; mediaName?: (id: string) => string | undefined};
type Json = Record<string, unknown>;
type Node = {type: string; attrs?: Json; content?: Node[]; text?: string; marks?: Node[]};

const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const markNames: Record<string, string> = {bold: 'strong', italic: 'em', underline: 'underline', strike: 'strike', code: 'code'};
const blockNames: Record<string, string> = {horizontalRule: 'rule', nestedExpand: 'expand'};
const pick = <T extends string>(options: readonly T[], value: unknown): T | undefined => {
  const lower = typeof value === 'string' ? value.toLowerCase() : value;
  return options.includes(lower as T) ? lower as T : undefined;
};
const compact = (value: Json) => {
  const result = Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && item !== null && item !== ''));
  return Object.keys(result).length ? result : undefined;
};
const id = (value: unknown) => typeof value === 'string' && uuid.test(value) ? value.toLowerCase() : undefined;
const positive = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
const linkTitle = (value: unknown) => {
  if (typeof value !== 'string') return undefined;
  const clean = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]|\p{Cs}/gu, '');
  const cut = clean.slice(0, 512);
  return (/[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut) || undefined;
};

function marksOut(marks: Node[] | undefined): DocMark[] | undefined {
  const result: DocMark[] = [];
  for (const mark of marks ?? []) {
    const simple = markNames[mark.type];
    if (simple) result.push({type: simple} as DocMark);
    else if (mark.type === 'link') {
      const href = typeof mark.attrs?.href === 'string' ? safeHref(mark.attrs.href) : null;
      const title = linkTitle(mark.attrs?.title);
      if (href) result.push({type: 'link', attrs: title ? {href, title} : {href}});
    } else if (mark.type === 'subsup') result.push({type: 'subsup', attrs: {type: mark.attrs?.type === 'sup' ? 'sup' : 'sub'}});
    else if (mark.type === 'textColor' || mark.type === 'backgroundColor') {
      const color = pick(mark.type === 'textColor' ? documentTextColors : highlightColors, mark.attrs?.color);
      if (color) result.push({type: mark.type, attrs: {color}});
    }
  }
  const code = result.some((mark) => mark.type === 'code');
  const allowed = code ? result.filter((mark) => mark.type === 'code' || mark.type === 'link') : result;
  return allowed.length ? allowed : undefined;
}

function inlineOut(nodes: Node[] | undefined): DocInline[] {
  const result: DocInline[] = [];
  for (const node of nodes ?? []) {
    const attrs = node.attrs ?? {};
    if (node.type === 'text' && node.text) {
      const marks = marksOut(node.marks);
      result.push(marks ? {type: 'text', text: node.text, marks} : {type: 'text', text: node.text});
    } else if (node.type === 'hardBreak') result.push({type: 'hardBreak'});
    else if (node.type === 'mention' && id(attrs.id))
      result.push({type: 'mention', attrs: attrs.kind === 'team' ? {id: id(attrs.id)!, kind: 'team'} : {id: id(attrs.id)!}});
    else if (node.type === 'emoji' && typeof attrs.shortName === 'string') {
      const check = checkDocument({type: 'doc', version: documentVersion, content: [{type: 'paragraph', content: [{type: 'emoji', attrs}]}]});
      result.push({type: 'emoji', attrs: check.ok ? compact({shortName: attrs.shortName, text: attrs.text}) as {shortName: string} : {shortName: ':grey_question:'}});
    } else if (node.type === 'date' && /^-?\d{1,15}$/.test(String(attrs.timestamp))) result.push({type: 'date', attrs: {timestamp: String(attrs.timestamp)}});
    else if (node.type === 'status') {
      const text = typeof attrs.text === 'string' ? attrs.text.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 64) : '';
      const palette = attrs.palette === documentPalette ? {palette: documentPalette} : {};
      if (text) result.push({type: 'status', attrs: {text, color: pick(statusColors, attrs.color) ?? 'neutral', ...palette}});
    } else if (node.type === 'mediaInline' && id(attrs.id)) result.push({type: 'mediaInline', attrs: {type: 'file', id: id(attrs.id)!}});
  }
  return result;
}

const withContent = <T extends Json>(node: T, content: unknown[]) => content.length ? {...node, content} : node;

function cellOut(node: Node) {
  const attrs = node.attrs ?? {};
  const widths = Array.isArray(attrs.colwidth) ? attrs.colwidth.filter((width): width is number => positive(width) !== undefined) : [];
  return {
    type: node.type as 'tableCell' | 'tableHeader',
    ...(compactAttrs({
      colspan: positive(attrs.colspan) && attrs.colspan !== 1 ? attrs.colspan : undefined,
      rowspan: positive(attrs.rowspan) && attrs.rowspan !== 1 ? attrs.rowspan : undefined,
      background: pick(cellColors, attrs.background),
      colwidth: widths.length ? widths : undefined,
    })),
    content: blocksOut(node.content),
  };
}
const compactAttrs = (value: Json) => {
  const attrs = compact(value);
  return attrs ? {attrs} : {};
};

function taskListOut(node: Node): DocBlock {
  const content: unknown[] = [];
  for (const item of node.content ?? []) {
    const [first, ...rest] = item.content ?? [];
    const localId = typeof item.attrs?.localId === 'string' && localIdPattern.test(item.attrs.localId) ? item.attrs.localId : newLocalId();
    content.push(withContent({type: 'taskItem', attrs: {localId, state: item.attrs?.checked ? 'DONE' : 'TODO'}}, inlineOut(first?.content)));
    for (const nested of rest) if (nested.type === 'taskList') content.push(taskListOut(nested));
  }
  return {type: 'taskList', content} as DocBlock;
}

function blockOut(node: Node): DocBlock | undefined {
  const attrs = node.attrs ?? {};
  const type = blockNames[node.type] ?? node.type;
  switch (node.type) {
  case 'paragraph': return withContent({type}, inlineOut(node.content)) as DocBlock;
  case 'heading': return withContent({type, attrs: {level: Math.min(6, Math.max(1, Number(attrs.level) || 1))}}, inlineOut(node.content)) as DocBlock;
  case 'bulletList': case 'blockquote': return {type, content: blocksOut(node.content)} as DocBlock;
  case 'listItem': return {type, content: blocksOut(node.content)} as unknown as DocBlock;
  case 'orderedList': {
    const order = positive(attrs.start);
    return {type, ...(order && order !== 1 ? {attrs: {order: Math.min(order, 99999)}} : {}), content: blocksOut(node.content)} as DocBlock;
  }
  case 'taskList': return taskListOut(node);
  case 'codeBlock': {
    const text = (node.content ?? []).map((child) => child.text ?? '').join('');
    const language = isCodeLanguage(attrs.language) ? attrs.language : undefined;
    return withContent({type, ...(language ? {attrs: {language}} : {})}, text ? [{type: 'text', text}] : []) as DocBlock;
  }
  case 'horizontalRule': return {type: 'rule'};
  case 'panel': {
    const palette = attrs.palette === documentPalette ? {palette: documentPalette} : {};
    return {type: 'panel', attrs: {panelType: pick(panelTypes, attrs.panelType) ?? 'info', ...palette}, content: blocksOut(node.content)};
  }
  case 'expand': case 'nestedExpand': {
    const title = typeof attrs.title === 'string' ? attrs.title.trim().slice(0, 255) : '';
    return {type: 'expand', ...(title ? {attrs: {title}} : {}), content: blocksOut(node.content)} as DocBlock;
  }
  case 'table': return {type, ...compactAttrs({
    isNumberColumnEnabled: attrs.isNumberColumnEnabled === true ? true : undefined,
    layout: attrs.layout === 'default' ? undefined : pick(tableLayouts, attrs.layout),
  }), content: (node.content ?? []).map((row) => ({type: 'tableRow', content: (row.content ?? []).map(cellOut)}))} as DocBlock;
  case 'mediaSingle': {
    const media = id(attrs.id);
    if (!media) return undefined;
    const width = typeof attrs.width === 'number' && attrs.width >= 5 && attrs.width <= 100 ? Math.round(attrs.width * 100) / 100 : undefined;
    return {type, attrs: compact({layout: pick(mediaLayouts, attrs.layout) ?? 'center', width}), content: [{type: 'media', attrs: compact({
      type: 'file', id: media, alt: typeof attrs.alt === 'string' ? attrs.alt.slice(0, 255) : undefined,
      width: positive(attrs.mediaWidth), height: positive(attrs.mediaHeight),
    })}]} as DocBlock;
  }
  default: return undefined;
  }
}

function blocksOut(nodes: Node[] | undefined): DocBlock[] {
  return (nodes ?? []).flatMap((node) => blockOut(node) ?? []);
}

const blank = (node: DocBlock) => node.type === 'paragraph' && !node.content?.length;

export function editorToDocument(json: JSONContent, retain?: (index: number) => DocBlock | undefined): RichDocument {
  const blocks = ((json.content ?? []) as Node[]).flatMap((node, index) => {
    const retained = retain?.(index);
    const block = retained ?? blockOut(node);
    return block ? [{block, disposable: !retained && blank(block)}] : [];
  });
  while (blocks.at(-1)?.disposable) blocks.pop();
  while (blocks[0]?.disposable) blocks.shift();
  return {type: 'doc', version: documentVersion, content: blocks.map(({block}) => block)};
}

export function documentReader(initial: ProseMirrorNode, stored: RichDocument) {
  // Unchanged tree nodes keep their original attributes even if the editor
  // represents an explicit default or a legacy structure differently.
  const originals = new WeakMap<ProseMirrorNode, DocBlock>();
  initial.forEach((node, _offset, index) => {
    const block = stored.content[index];
    if (block) originals.set(node, block);
  });
  return (current: ProseMirrorNode) => editorToDocument(current.toJSON(), (index) => originals.get(current.child(index)));
}

export function isEmptyDocument(document: RichDocument) {
  return !document.content.length;
}

const markIn: Record<string, string> = {strong: 'bold', em: 'italic', underline: 'underline', strike: 'strike', code: 'code'};

function inlineIn(nodes: DocInline[] | undefined, names: EditorNames): JSONContent[] {
  return (nodes ?? []).map((node): JSONContent => {
    switch (node.type) {
    case 'text': return {type: 'text', text: node.text, ...(node.marks?.length ? {marks: node.marks.map((mark): {type: string; attrs?: Json} =>
      markIn[mark.type] ? {type: markIn[mark.type]!} : {type: mark.type, attrs: 'attrs' in mark ? {...mark.attrs} : {}})} : {})};
    case 'mention': return {type: 'mention', attrs: {...node.attrs, label: names.mentionName?.(mentionKey(node.attrs)) ?? ''}};
    case 'mediaInline': return {type: 'mediaInline', attrs: {id: node.attrs.id, name: names.mediaName?.(node.attrs.id) ?? ''}};
    case 'hardBreak': return {type: 'hardBreak'};
    default: return {type: node.type, attrs: {...node.attrs}};
    }
  });
}

type AnyBlock = {type: string; attrs?: Json; content?: unknown[]};
function blocksIn(nodes: AnyBlock[] | undefined, names: EditorNames, inCell = false): JSONContent[] {
  return (nodes ?? []).map((node) => blockIn(node, names, inCell));
}

function taskListIn(node: AnyBlock, names: EditorNames): JSONContent {
  const items: JSONContent[] = [];
  for (const child of (node.content ?? []) as AnyBlock[]) {
    if (child.type === 'taskItem') {
      items.push({type: 'taskItem', attrs: {localId: child.attrs?.localId, checked: child.attrs?.state === 'DONE'},
        content: [{type: 'paragraph', content: inlineIn(child.content as DocInline[] | undefined, names)}]});
    } else if (child.type === 'taskList' && items.length) {
      const previous = items.at(-1)!;
      const existing = previous.content!.find((part) => part.type === 'taskList');
      const nested = taskListIn(child, names);
      if (existing) existing.content!.push(...nested.content!);
      else previous.content!.push(nested);
    }
  }
  return {type: 'taskList', content: items};
}

function blockIn(node: AnyBlock, names: EditorNames, inCell: boolean): JSONContent {
  const attrs = node.attrs ?? {};
  const children = node.content as AnyBlock[] | undefined;
  switch (node.type) {
  case 'paragraph': case 'heading': return {type: node.type, ...(node.attrs ? {attrs} : {}), content: inlineIn(children as DocInline[] | undefined, names)};
  case 'listItem': {
    const content = blocksIn(children, names);
    return {type: 'listItem', content: content[0]?.type === 'paragraph' ? content : [{type: 'paragraph'}, ...content]};
  }
  case 'orderedList': return {type: 'orderedList', attrs: {start: attrs.order ?? 1}, content: blocksIn(children, names)};
  case 'taskList': return taskListIn(node, names);
  case 'codeBlock': return {type: 'codeBlock', attrs: {language: attrs.language ?? null}, content: (children ?? []).map((text) => ({type: 'text', text: (text as unknown as {text: string}).text}))};
  case 'rule': return {type: 'horizontalRule'};
  case 'expand': return {type: inCell ? 'nestedExpand' : 'expand', attrs: {title: attrs.title ?? '', open: true}, content: blocksIn(children, names)};
  case 'table': return {type: 'table', attrs: {isNumberColumnEnabled: attrs.isNumberColumnEnabled ?? false, layout: attrs.layout ?? 'default'},
    content: (children ?? []).map((row) => ({type: 'tableRow', content: ((row.content ?? []) as AnyBlock[]).map((cell) => ({
      type: cell.type,
      attrs: {colspan: cell.attrs?.colspan ?? 1, rowspan: cell.attrs?.rowspan ?? 1, colwidth: cell.attrs?.colwidth ?? null, background: cell.attrs?.background ?? null},
      content: blocksIn(cell.content as AnyBlock[] | undefined, names, true),
    }))}))};
  case 'mediaSingle': {
    const media = (children?.[0]?.attrs ?? {}) as Json;
    return {type: 'mediaSingle', attrs: {
      id: media.id, alt: media.alt ?? null, layout: attrs.layout ?? 'center', width: attrs.width ?? null,
      mediaWidth: media.width ?? null, mediaHeight: media.height ?? null, name: names.mediaName?.(media.id as string) ?? '',
    }};
  }
  default: return {type: node.type, ...(node.attrs ? {attrs} : {}), content: blocksIn(children, names, inCell)};
  }
}

export function documentToEditor(document: RichDocument, names: EditorNames = {}): JSONContent {
  const content = blocksIn(document.content as AnyBlock[], names);
  return {type: 'doc', content: content.length ? content : [{type: 'paragraph'}]};
}
