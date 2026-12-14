import { codeLanguage } from './code-language';
import type { Loose, LooseCell, LooseItem } from './fit';
import { cleanText, truncate } from './inline';
import type { DocBlock, DocInline } from './model';
import { WikiInline } from './wiki-inline';
import { panelTypeOf, wikiPanels } from './wiki-palette';

type List = Extract<Loose, {type: 'bulletList' | 'orderedList'}>;
type Table = Extract<Loose, {type: 'table'}>;

export const blockMacro = /^\{(code|noformat|quote|panel|info|note|warning|tip|expand)(?::([^}\n]*))?\}/;
export const listLine = /^([*#]+|-)[ \t]+(.*)$/;
export const ruleLine = /^-{4,}\s*$/;
const headingLine = /^h([1-6])\.(?:[ \t]+|$)(.*)$/;
const quoteLine = /^bq\.(?:[ \t]+|$)(.*)$/;
const mediaLine = /^!([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})(?:\|[^!\n]*)?!\s*$/i;
const maxMacroDepth = 8;
const maxListDepth = 64;

const paragraph = (content: DocInline[]): DocBlock => content.length ? {type: 'paragraph', content} : {type: 'paragraph'};
const inline = (text: string) => WikiInline.parse(text);

function parameters(raw: string | undefined) {
  const named = new Map<string, string>();
  let positional: string | undefined;
  for (const part of (raw ?? '').split('|')) {
    const at = part.indexOf('=');
    if (at < 0) positional ??= part.trim() || undefined;
    else named.set(part.slice(0, at).trim().toLowerCase(), part.slice(at + 1).trim());
  }
  return {named, positional};
}

function cells(row: string): LooseCell[] {
  const out: LooseCell[] = [];
  let index = 0;
  while (index < row.length && row[index] === '|') {
    const header = row[index + 1] === '|';
    index += header ? 2 : 1;
    const start = index;
    let bracket = 0;
    let code = false;
    for (; index < row.length; index++) {
      const char = row[index];
      if (char === '\\') index++;
      else if (!code && char === '{' && row[index + 1] === '{') [code, index] = [true, index + 1];
      else if (code && char === '}' && row[index + 1] === '}') [code, index] = [false, index + 1];
      else if (!code && char === '[' && row.indexOf(']', index) > index) bracket++;
      else if (!code && char === ']' && bracket) bracket--;
      else if (!code && !bracket && char === '|') break;
    }
    const text = row.slice(start, index).trim();
    if (index >= row.length && !text) break;
    out.push({type: header ? 'tableHeader' : 'tableCell', content: text ? [paragraph(inline(text))] : []});
  }
  return out;
}

class Open {
  readonly out: Loose[] = [];
  private paragraphLines: string[] = [];
  private lists: {kind: string; list: List}[] = [];
  private item?: {node: LooseItem; lines: string[]};
  private table?: Table;

  line(text: string) {
    if (this.item) this.item.lines.push(text);
    else {
      this.closeTable();
      this.paragraphLines.push(text);
    }
  }

  block(block: Loose) {
    this.close();
    this.out.push(block);
  }

  listItem(markers: string, text: string) {
    this.closeParagraph();
    this.closeTable();
    this.closeItem();
    const levels = (markers === '-' ? '*' : markers).slice(0, maxListDepth);
    let keep = 0;
    while (keep < this.lists.length && keep < levels.length && this.lists[keep]!.kind === levels[keep]) keep++;
    this.lists.length = keep;
    for (let level = keep; level < levels.length; level++) {
      const list: List = levels[level] === '#' ? {type: 'orderedList', content: []} : {type: 'bulletList', content: []};
      if (!level) this.out.push(list);
      else {
        const parent = this.lists[level - 1]!.list;
        if (!parent.content.length) parent.content.push({type: 'listItem', content: []});
        parent.content.at(-1)!.content.push(list);
      }
      this.lists.push({kind: levels[level]!, list});
    }
    const node: LooseItem = {type: 'listItem', content: []};
    this.lists.at(-1)!.list.content.push(node);
    this.item = {node, lines: [text]};
  }

  row(text: string) {
    this.closeParagraph();
    this.closeList();
    const content = cells(text);
    if (!content.length) return;
    if (!this.table) {
      this.table = {type: 'table', content: []};
      this.out.push(this.table);
    }
    this.table.content.push({type: 'tableRow', content});
  }

  close() {
    this.closeParagraph();
    this.closeList();
    this.closeTable();
  }

  private closeParagraph() {
    if (this.paragraphLines.length) this.out.push(paragraph(inline(this.paragraphLines.join('\n'))));
    this.paragraphLines = [];
  }

  private closeItem() {
    if (this.item) this.item.node.content.unshift(paragraph(inline(this.item.lines.join('\n'))));
    this.item = undefined;
  }

  private closeList() {
    this.closeItem();
    this.lists = [];
  }

  private closeTable() {
    this.table = undefined;
  }
}

export class WikiBlocks {
  constructor(private readonly source: string) {}

  parse(from: number, to: number, depth: number): Loose[] {
    const source = this.source;
    const open = new Open();
    let position = from;
    while (position < to) {
      const newline = source.indexOf('\n', position);
      const lineEnd = newline < 0 || newline > to ? to : newline;
      const line = source.slice(position, lineEnd);
      const trimmed = line.trimStart();
      const offset = position + line.length - trimmed.length;
      let next = lineEnd + 1;
      const macro = depth < maxMacroDepth ? blockMacro.exec(trimmed) : null;
      let match: RegExpExecArray | null;
      if (!trimmed.trim()) open.close();
      else if (macro) next = this.macro(open, macro, offset + macro[0].length, to, depth);
      else if ((match = headingLine.exec(trimmed)))
        open.block({type: 'heading', attrs: {level: Number(match[1]) as 1}, ...content(inline(match[2]!))});
      else if ((match = quoteLine.exec(trimmed))) open.block({type: 'blockquote', content: [paragraph(inline(match[1]!))]});
      else if (ruleLine.test(trimmed)) open.block({type: 'rule'});
      else if ((match = mediaLine.exec(trimmed)))
        open.block({type: 'mediaSingle', content: [{type: 'media', attrs: {type: 'file', id: match[1]!.toLowerCase()}}]});
      else if ((match = listLine.exec(trimmed))) open.listItem(match[1]!, match[2]!);
      else if (trimmed.startsWith('|')) open.row(trimmed);
      else open.line(line);
      position = next;
    }
    open.close();
    return open.out;
  }

  private macro(open: Open, macro: RegExpExecArray, start: number, to: number, depth: number) {
    const name = macro[1]!;
    const closing = '{' + name + '}';
    const found = this.source.indexOf(closing, start);
    const end = found < 0 || found + closing.length > to ? to : found;
    const after = end === to ? to : end + closing.length;
    const {named, positional} = parameters(macro[2]);
    if (name === 'code' || name === 'noformat') {
      const code = this.source.slice(start, end).replace(/^\n/, '').replace(/\n$/, '');
      const requested = name === 'code' ? named.get('language') ?? positional : undefined;
      const language = codeLanguage(requested);
      open.block({type: 'codeBlock', ...(language ? {attrs: {language}} : {}), ...(code ? {content: [{type: 'text', text: code}]} : {})});
      return after;
    }
    const inner = this.parse(start, end, depth + 1);
    const title = truncate(cleanText((name === 'expand' ? named.get('title') ?? positional : named.get('title')) ?? ''), 255).trim();
    if (name === 'quote') {
      if (inner.length) open.block({type: 'blockquote', content: inner});
    } else if (name === 'expand') {
      if (inner.length || title) open.block({type: 'expand', ...(title ? {attrs: {title}} : {}), content: inner});
    } else {
      const heading = title ? [paragraph([{type: 'text', text: title, marks: [{type: 'strong'}]}])] : [];
      const panelType = name === 'panel' ? panelTypeOf(named.get('bgcolor')) : wikiPanels[name]!;
      if (inner.length || title) open.block({type: 'panel', attrs: {panelType}, content: [...heading, ...inner]});
    }
    return after;
  }
}

const content = (items: DocInline[]) => items.length ? {content: items} : {};
