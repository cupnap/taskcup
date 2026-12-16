import { characterLength, normalizeDocumentText } from './size';
import {
  cellColors, codeLanguages, documentLimits, documentVersion, highlightColors, mediaLayouts, panelTypes,
  statusColors, tableLayouts, documentTextColors, type DocMark, type RichDocument,
} from './model';
import { safeHref } from './href';
import { documentPalette } from './palette';
import { documentByteLength } from './size';

export type DocumentProblemCode = 'DOCUMENT_INVALID' | 'DOCUMENT_TOO_DEEP' | 'DOCUMENT_TOO_LARGE';
export type DocumentLimit = 'nodes' | 'depth' | 'text' | 'bytes' | 'table';
export type DocumentProblem = {code: DocumentProblemCode; message: string; path: (string | number)[]; limit?: DocumentLimit};
export type DocumentCheck = {ok: true; document: RichDocument} | {ok: false; problem: DocumentProblem};

type Json = Record<string, unknown>;
type Path = (string | number)[];
class Problem extends Error {
  constructor(readonly code: DocumentProblemCode, message: string, readonly path: Path, readonly limit?: DocumentLimit) {
    super(message);
  }
}
const tooLarge = (limit: DocumentLimit, message: string, path: Path) =>
  new Problem(limit === 'depth' ? 'DOCUMENT_TOO_DEEP' : 'DOCUMENT_TOO_LARGE', message, path, limit);
const invalid = (path: Path, message: string) => new Problem('DOCUMENT_INVALID', message, path);

const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const localId = /^[A-Za-z0-9_-]{1,64}$/;
const forbiddenText = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Cs}]/u;
const forbiddenCode = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Cs}]/u;
const emojiText = /^[\p{Extended_Pictographic}\p{Emoji_Component}\p{Emoji_Modifier}‍️⃣]{1,16}$/u;
const singleLine = /^[^\r\n]*$/;
const shortName = /^:[a-z0-9_+-]{1,64}:$/;
const timestamp = /^-?\d{1,15}$/;
const minTime = -62135596800000;
const maxTime = 253402300799999;

const inline = ['text', 'hardBreak', 'mention', 'emoji', 'date', 'status', 'mediaInline'] as const;
const nestedBlocks = ['paragraph', 'bulletList', 'orderedList', 'taskList', 'codeBlock', 'mediaSingle'] as const;
const richBlocks = [...nestedBlocks, 'heading', 'blockquote', 'rule', 'panel'] as const;
const children: Record<string, readonly string[]> = {
  doc: [...richBlocks, 'expand', 'table'],
  paragraph: inline, heading: inline, taskItem: inline,
  bulletList: ['listItem'], orderedList: ['listItem'],
  listItem: nestedBlocks,
  taskList: ['taskItem', 'taskList'],
  blockquote: [...nestedBlocks, 'heading'],
  codeBlock: ['text'],
  panel: [...nestedBlocks, 'heading', 'blockquote', 'rule'],
  expand: [...richBlocks, 'table'],
  table: ['tableRow'], tableRow: ['tableCell', 'tableHeader'],
  tableCell: [...richBlocks, 'expand'], tableHeader: [...richBlocks, 'expand'],
  mediaSingle: ['media'],
};
const leaves = new Set(['text', 'hardBreak', 'mention', 'emoji', 'date', 'status', 'mediaInline', 'media', 'rule']);
const required = new Set(['bulletList', 'orderedList', 'listItem', 'taskList', 'blockquote', 'panel', 'expand', 'table', 'tableRow',
  'tableCell', 'tableHeader', 'mediaSingle']);
const markOrder: DocMark['type'][] = ['link', 'strong', 'em', 'underline', 'strike', 'subsup', 'textColor', 'backgroundColor', 'code'];

function record(value: unknown, path: Path): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid(path, 'Expected an object');
  return value as Json;
}

function keys(value: Json, allowed: readonly string[], path: Path) {
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) throw invalid([...path, key], 'Unknown property');
}

function string(value: unknown, path: Path, max: number, pattern?: RegExp) {
  if (typeof value !== 'string' || value.length > max || forbiddenText.test(value) || (pattern && !pattern.test(value)))
    throw invalid(path, 'Invalid text value');
  return value;
}

function integer(value: unknown, path: Path, min: number, max: number) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw invalid(path, 'Invalid number');
  return value;
}

function choice<T extends string>(value: unknown, options: readonly T[], path: Path, lower = false): T {
  const candidate = typeof value === 'string' && lower ? value.toLowerCase() : value;
  if (!options.includes(candidate as T)) throw invalid(path, 'Unsupported value');
  return candidate as T;
}

type AttrSpec = Record<string, {required?: boolean; read: (value: unknown, path: Path) => unknown}>;
const paletteAttr: AttrSpec[string] = {read: (value, path) => choice(value, [documentPalette], path)};
const specs: Record<string, AttrSpec> = {
  heading: {level: {required: true, read: (v, p) => integer(v, p, 1, 6)}},
  orderedList: {order: {read: (v, p) => integer(v, p, 1, 99999)}},
  taskList: {localId: {read: (v, p) => string(v, p, 64, localId)}},
  taskItem: {
    localId: {required: true, read: (v, p) => string(v, p, 64, localId)},
    state: {required: true, read: (v, p) => choice(v, ['TODO', 'DONE'], p)},
  },
  codeBlock: {language: {read: (v, p) => choice(v, codeLanguages, p, true)}},
  panel: {panelType: {required: true, read: (v, p) => choice(v, panelTypes, p)}, palette: paletteAttr},
  expand: {title: {read: (v, p) => string(v, p, 255, singleLine).trim()}},
  table: {
    isNumberColumnEnabled: {read: (v, p) => { if (typeof v !== 'boolean') throw invalid(p, 'Expected a boolean'); return v; }},
    layout: {read: (v, p) => choice(v, tableLayouts, p)},
  },
  tableCell: cellSpec(), tableHeader: cellSpec(),
  mediaSingle: {
    layout: {read: (v, p) => choice(v, mediaLayouts, p)},
    width: {read: (v, p) => {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 5 || v > 100) throw invalid(p, 'Invalid width');
      return Math.round(v * 100) / 100;
    }},
  },
  media: {
    type: {required: true, read: (v, p) => choice(v, ['file'], p)},
    id: {required: true, read: (v, p) => string(v, p, 36, uuid).toLowerCase()},
    alt: {read: (v, p) => string(v, p, 255, singleLine)},
    width: {read: (v, p) => integer(v, p, 1, 20000)},
    height: {read: (v, p) => integer(v, p, 1, 20000)},
  },
  mediaInline: {
    type: {required: true, read: (v, p) => choice(v, ['file'], p)},
    id: {required: true, read: (v, p) => string(v, p, 36, uuid).toLowerCase()},
  },
  mention: {
    id: {required: true, read: (v, p) => string(v, p, 36, uuid).toLowerCase()},
    kind: {read: (v, p) => choice(v, ['team'], p)},
    text: {read: (v, p) => { string(v, p, 300); return undefined; }},
  },
  emoji: {
    shortName: {required: true, read: (v, p) => string(v, p, 66, shortName)},
    text: {read: (v, p) => string(v, p, 32, emojiText)},
  },
  date: {timestamp: {required: true, read: (v, p) => {
    const value = string(v, p, 16, timestamp);
    const time = Number(value);
    if (time < minTime || time > maxTime) throw invalid(p, 'Date out of range');
    return String(time);
  }}},
  status: {
    text: {required: true, read: (v, p) => {
      const value = string(v, p, 64).trim();
      if (!value || /[\r\n\t]/.test(value)) throw invalid(p, 'Invalid status text');
      return value;
    }},
    color: {required: true, read: (v, p) => choice(v, statusColors, p)},
    palette: paletteAttr,
  },
};

function cellSpec(): AttrSpec {
  return {
    colspan: {read: (v, p) => integer(v, p, 1, 50)},
    rowspan: {read: (v, p) => integer(v, p, 1, 1000)},
    background: {read: (v, p) => choice(v, cellColors, p, true)},
    colwidth: {read: (v, p) => {
      if (!Array.isArray(v) || v.length > 50) throw invalid(p, 'Invalid column widths');
      return v.map((width, index) => integer(width, [...p, index], 1, 5000));
    }},
  };
}

function readAttrs(type: string, value: unknown, path: Path) {
  const spec = specs[type];
  if (!spec) {
    if (value === undefined || (value && typeof value === 'object' && !Array.isArray(value) && !Object.keys(value).length)) return undefined;
    throw invalid(path, 'This node takes no attributes');
  }
  const input = value === undefined ? {} : record(value, path);
  keys(input, Object.keys(spec), path);
  const output: Json = {};
  for (const [name, {required: needed, read}] of Object.entries(spec)) {
    const raw = input[name];
    if (raw === undefined || raw === null) {
      if (needed) throw invalid([...path, name], 'Missing attribute');
      continue;
    }
    const parsed = read(raw, [...path, name]);
    if (parsed !== undefined) output[name] = parsed;
  }
  return Object.keys(output).length ? output : undefined;
}

function readMarks(value: unknown, path: Path, inCode: boolean): DocMark[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw invalid(path, 'Expected a list of marks');
  if (inCode && value.length) throw invalid(path, 'Code blocks take plain text');
  if (value.length > markOrder.length) throw invalid(path, 'Too many marks');
  const seen = new Map<DocMark['type'], DocMark>();
  value.forEach((raw, index) => {
    const at = [...path, index];
    const mark = record(raw, at);
    keys(mark, ['type', 'attrs'], at);
    const type = choice(mark.type, markOrder, [...at, 'type']);
    if (seen.has(type)) throw invalid(at, 'Duplicate mark');
    const attrsPath = [...at, 'attrs'];
    if (['strong', 'em', 'underline', 'strike', 'code'].includes(type)) {
      readAttrs('mark', mark.attrs, attrsPath);
      seen.set(type, {type} as DocMark);
      return;
    }
    const attrs = record(mark.attrs, attrsPath);
    if (type === 'subsup') {
      keys(attrs, ['type'], attrsPath);
      seen.set(type, {type, attrs: {type: choice(attrs.type, ['sub', 'sup'], [...attrsPath, 'type'])}});
    } else if (type === 'link') {
      keys(attrs, ['href', 'title'], attrsPath);
      const href = typeof attrs.href === 'string' ? safeHref(attrs.href) : null;
      if (!href) throw invalid([...attrsPath, 'href'], 'Only http, https, mailto and in-app links are allowed');
      const title = attrs.title === undefined || attrs.title === null ? undefined : string(attrs.title, [...attrsPath, 'title'], 512);
      seen.set(type, {type, attrs: title ? {href, title} : {href}});
    } else {
      keys(attrs, ['color'], attrsPath);
      const palette = type === 'textColor' ? documentTextColors : highlightColors;
      seen.set(type, {type, attrs: {color: choice(attrs.color, palette, [...attrsPath, 'color'], true)}} as DocMark);
    }
  });
  if (seen.has('code') && [...seen.keys()].some((type) => type !== 'code' && type !== 'link'))
    throw invalid(path, 'Inline code combines only with links');
  if (!seen.size) return undefined;
  return markOrder.flatMap((type) => seen.get(type) ?? []);
}

type Frame = {
  input: unknown; path: Path; parent: string; depth: number; output: Json[];
  inTable: boolean; inExpand: boolean;
};

const sameMarks = (a?: DocMark[], b?: DocMark[]) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);

function pushText(output: Json[], text: string, marks: DocMark[] | undefined, inCode: boolean) {
  const lines = inCode ? [text] : text.split('\n');
  lines.forEach((line, index) => {
    if (index) output.push({type: 'hardBreak'});
    if (!line) return;
    const previous = output.at(-1);
    if (previous?.type === 'text' && sameMarks(previous.marks as DocMark[] | undefined, marks)) {
      previous.text = (previous.text as string) + line;
      return;
    }
    output.push(marks ? {type: 'text', text: line, marks} : {type: 'text', text: line});
  });
}

// `unbounded` checks only the structure: legacy Markdowns read as documents may exceed the size limits for new input.
export type DocumentCheckOptions = {unbounded?: boolean};

export function checkDocument(input: unknown, options: DocumentCheckOptions = {}): DocumentCheck {
  try {
    return {ok: true, document: readDocument(input, options.unbounded ? Infinity : 1)};
  } catch (error) {
    if (error instanceof Problem) return {ok: false, problem: {code: error.code, message: error.message, path: error.path, ...(error.limit && {limit: error.limit})}};
    throw error;
  }
}

function readDocument(input: unknown, scale: number): RichDocument {
  const root = record(input, []);
  keys(root, ['type', 'version', 'content'], []);
  if (root.type !== 'doc') throw invalid(['type'], 'Expected a document');
  if (root.version !== documentVersion) throw invalid(['version'], 'Unsupported document version');
  const content: Json[] = [];
  const stack: Frame[] = [];
  const queue = (items: unknown, path: Path, parent: string, depth: number, output: Json[], flags: {inTable: boolean; inExpand: boolean}) => {
    if (items === undefined && !required.has(parent)) return;
    if (!Array.isArray(items)) throw invalid(path, 'Expected a list of nodes');
    if (!items.length && required.has(parent)) throw invalid(path, 'This node needs content');
    if (items.length > documentLimits.maxNodes * scale) throw tooLarge('nodes', 'Document has too many nodes', path);
    if (depth > documentLimits.maxDepth) throw tooLarge('depth', 'Document nesting is too deep', path);
    for (let index = items.length - 1; index >= 0; index--)
      stack.push({input: items[index], path: [...path, index], parent, depth, output, ...flags});
  };
  if (!Array.isArray(root.content)) throw invalid(['content'], 'Expected a list of nodes');
  queue(root.content, ['content'], 'doc', 1, content, {inTable: false, inExpand: false});
  let nodes = 0;
  let textLength = 0;
  const taskIds = new Set<string>();
  const order: {frame: Frame; node: Json}[] = [];
  while (stack.length) {
    const frame = stack.pop()!;
    if (++nodes > documentLimits.maxNodes * scale) throw tooLarge('nodes', 'Document has too many nodes', frame.path);
    const raw = record(frame.input, frame.path);
    const type = typeof raw.type === 'string' ? raw.type : '';
    if (!children[frame.parent]!.includes(type)) throw invalid([...frame.path, 'type'], 'Node is not allowed here');
    if (type === 'table' && frame.inTable) throw invalid(frame.path, 'Tables cannot be nested');
    if (type === 'expand' && frame.inExpand) throw invalid(frame.path, 'Expand blocks cannot be nested');
    if (type === 'text') {
      keys(raw, ['type', 'text', 'marks'], frame.path);
      const inCode = frame.parent === 'codeBlock';
      const value = typeof raw.text === 'string' ? normalizeDocumentText(raw.text) : null;
      if (value === null || (inCode ? forbiddenCode : forbiddenText).test(value))
        throw invalid([...frame.path, 'text'], 'Invalid text value');
      textLength += characterLength(value);
      if (textLength > documentLimits.maxText * scale) throw tooLarge('text', 'Document text is too long', frame.path);
      pushText(frame.output, value, readMarks(raw.marks, [...frame.path, 'marks'], inCode), inCode);
      continue;
    }
    keys(raw, leaves.has(type) ? ['type', 'attrs'] : ['type', 'attrs', 'content'], frame.path);
    const node: Json = {type};
    const attrs = readAttrs(type, raw.attrs, [...frame.path, 'attrs']);
    if (attrs) node.attrs = attrs;
    if (type === 'taskItem') {
      const id = (attrs as {localId: string}).localId;
      if (taskIds.has(id)) throw invalid([...frame.path, 'attrs', 'localId'], 'Checklist item IDs must be unique');
      taskIds.add(id);
    }
    frame.output.push(node);
    if (leaves.has(type)) continue;
    const output: Json[] = [];
    node.content = output;
    order.push({frame, node});
    queue(raw.content, [...frame.path, 'content'], type, frame.depth + 1, output, {
      inTable: frame.inTable || type === 'table', inExpand: frame.inExpand || type === 'expand',
    });
  }
  for (const {frame, node} of order.reverse()) shape(node, frame.path, scale);
  if (documentByteLength(input) > documentLimits.maxBytes * scale) throw tooLarge('bytes', 'Document is too large', []);
  return {type: 'doc', version: documentVersion, content: content as RichDocument['content']};
}

function tableArea(rows: Json[]) {
  let width = 0;
  for (const row of rows) {
    let cells = 0;
    for (const cell of (row.content ?? []) as Json[]) cells += ((cell.attrs as {colspan?: number} | undefined)?.colspan ?? 1);
    width = Math.max(width, cells);
  }
  return {width, cells: width * rows.length};
}

function shape(node: Json, path: Path, scale: number) {
  const content = node.content as Json[];
  if (node.type === 'table') {
    const {width, cells} = tableArea(content);
    if (width > documentLimits.maxTableColumns * scale || cells > documentLimits.maxTableCells * scale)
      throw tooLarge('table', 'Table is too large', path);
  }
  if (!content.length) {
    if (required.has(node.type as string)) throw invalid([...path, 'content'], 'This node needs content');
    delete node.content;
  }
  if (node.type === 'mediaSingle' && content.length !== 1) throw invalid([...path, 'content'], 'Media blocks hold one file');
  if (node.type === 'taskList' && content[0]?.type !== 'taskItem') throw invalid([...path, 'content', 0], 'Checklists start with an item');
  if (node.type === 'listItem' && content[0] && !['paragraph', 'codeBlock', 'mediaSingle'].includes(content[0].type as string))
    throw invalid([...path, 'content', 0], 'List items start with a paragraph');
}
