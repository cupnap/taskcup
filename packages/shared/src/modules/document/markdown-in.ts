import MarkdownIt from 'markdown-it';
import { addedMentionReferences, mentionKey } from '../notification/mentions';
import { codeLanguage } from './code-language';
import { fitBlocks, type Loose, type LooseItem } from './fit';
import { cleanText, Inlines, trimInlines, truncate, withMark } from './inline';
import { documentVersion, type DocBlock, type DocMark, type DocMedia, type RichDocument } from './model';
import { safeHref } from './href';
import { backticks } from './markdown-backticks';
import { readPictureSizes, trailingSize } from './markdown-picture-size';
import { typedTable } from './markdown-typed';

type Token = ReturnType<MarkdownIt['parse']>[number];
type Piece = Inlines | DocMedia;
type Frame = {blocks: Loose[]} | {items: LooseItem[]};
type Heading = Extract<DocBlock, {type: 'heading'}>;
// How a tracker names files in its Markdown. `address` puts another address in place of the one a link or a picture has, or only
// text in place of a picture; `pictureSizes` reads the sizes some trackers write next to a picture.
export type MarkdownReading = {
  pictureSizes?: boolean;
  address?: (url: string, picture?: {alt: string}) => string | {text: string};
};
// `table`: the text is a table, which a document keeps as it was typed, with the bars its cells have.
type Reading = MarkdownReading & {allowedMentions?: Set<string>; table?: boolean};

const attachmentPath = /^\/api\/issues\/[A-Za-z][A-Za-z0-9_]*-\d+\/attachments\/([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})(?:[?#].*)?$/i;
const containerMarkers = /^(?: {0,3}(?:>[ \t]?|(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)))+/;
const maxBlockNesting = 32;

// HTML stays inert when parsed, including mention-like strings in literal tag attributes.
const literalTag = /^<(?:\/?[a-z][a-z0-9-]*(?:\s+(?:[^"'<>]|"[^"]*"|'[^']*')*)?\/?|!--[\s\S]*?--)>/i;
const mentionToken = /@\[(team:)?([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\]/gi;
const inlineNesting = 64;

const parser = new MarkdownIt('commonmark', {html: false});
Object.assign(parser.options, {maxNesting: Number.MAX_SAFE_INTEGER});
// At this point the fence and indented-code rules have already had a chance
// to consume their literal lines. Flatten excess container markers only
// when the tokenizer is actually opening another block.
parser.block.ruler.before('blockquote', 'bounded_containers', (state, line) => {
  if (state.level < maxBlockNesting) return false;
  const start = state.bMarks[line]! + state.tShift[line]!;
  const text = state.src.slice(start, state.eMarks[line]);
  const markers = containerMarkers.exec(text);
  if (!markers) return false;
  state.line = line + 1;
  state.push('paragraph_open', 'p', 1);
  const inline = state.push('inline', '', 0);
  inline.content = text.slice(markers[0].length);
  inline.children = [];
  state.push('paragraph_close', 'p', -1);
  return true;
});
parser.validateLink = () => true;
parser.normalizeLink = (url) => url;
parser.normalizeLinkText = (text) => text;
parser.core.ruler.disable('text_join');
parser.inline.ruler.before('html_inline', 'literal_tag', (state, silent) => {
  if (state.src[state.pos] !== '<') return false;
  const tag = literalTag.exec(state.src.slice(state.pos, state.posMax))?.[0];
  if (!tag) return false;
  if (!silent) state.push('literal_tag', '', 0).content = tag;
  state.pos += tag.length;
  return true;
});
parser.inline.ruler.at('backticks', backticks);
readPictureSizes(parser);
const inlineParser: MarkdownIt = Object.create(parser, {options: {value: {...parser.options, maxNesting: inlineNesting}}});
parser.core.ruler.at('inline', (state) => {
  for (const token of state.tokens)
    if (token.type === 'inline') parser.inline.parse(token.content, inlineParser, state.env, token.children ??= []);
});

const trailingLine = (value: string) => value.endsWith('\n') ? value.slice(0, -1) : value;

function plain(tokens: Token[] | null): string {
  let out = '';
  for (const token of tokens ?? []) {
    if (token.type === 'softbreak') out += '\n';
    else if (token.type === 'image') out += plain(token.children);
    else if (['text', 'text_special', 'code_inline', 'literal_tag'].includes(token.type)) out += token.content;
  }
  return out;
}

function blocks(tokens: Token[], reading: Reading): Loose[] {
  const top: Loose[] = [];
  const frames: Frame[] = [{blocks: top}];
  const out = () => {
    const frame = frames.at(-1)!;
    return 'blocks' in frame ? frame.blocks : frame.items.at(-1)!.content;
  };
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    switch (token.type) {
      case 'paragraph_open': {
        const {children, content} = tokens[++index]!;
        out().push(...paragraph(children, content.includes('\\|') && typedTable(content.split('\n')).dashes >= 0 ? {...reading, table: true} : reading));
        break;
      }
      case 'heading_open': {
        const heading = inline(tokens[++index]!.children, false, reading)[0] as Inlines;
        out().push({type: 'heading', attrs: {level: Number(token.tag.slice(1)) as Heading['attrs']['level']}, ...(heading.empty ? {} : {content: heading.items})});
        break;
      }
      case 'hr': out().push({type: 'rule'}); break;
      case 'code_block': case 'fence': {
        const code = cleanText(trailingLine(token.content));
        const language = token.type === 'fence' ? codeLanguage(parser.utils.unescapeAll(token.info).trim().split(/\s+/)[0]) : undefined;
        out().push({type: 'codeBlock', ...(language ? {attrs: {language}} : {}), ...(code ? {content: [{type: 'text', text: code}]} : {})});
        break;
      }
      case 'blockquote_open': {
        const content: Loose[] = [];
        out().push({type: 'blockquote', content});
        frames.push({blocks: content});
        break;
      }
      case 'bullet_list_open': case 'ordered_list_open': {
        const items: LooseItem[] = [];
        const start = Number(token.attrGet('start') ?? 1);
        const order = start > 1 ? {attrs: {order: Math.min(start, 99999)}} : {};
        out().push(token.type === 'ordered_list_open' ? {type: 'orderedList', ...order, content: items} : {type: 'bulletList', content: items});
        frames.push({items});
        break;
      }
      case 'list_item_open': {
        const frame = frames.at(-1)!;
        if ('items' in frame) frame.items.push({type: 'listItem', content: []});
        break;
      }
      case 'blockquote_close': case 'bullet_list_close': case 'ordered_list_close': frames.pop(); break;
    }
  }
  return top;
}

function paragraph(children: Token[] | null, reading: Reading): DocBlock[] {
  const pieces = inline(children, true, reading);
  if (pieces.length === 1) {
    const only = pieces[0] as Inlines;
    return [{type: 'paragraph', ...(only.empty ? {} : {content: only.items})}];
  }
  return pieces.flatMap((piece, index): DocBlock[] => {
    if (!(piece instanceof Inlines)) return [{type: 'mediaSingle', content: [piece]}];
    const content = trimInlines(piece.items, index > 0, index < pieces.length - 1);
    return content.length ? [{type: 'paragraph', content}] : [];
  });
}

function inline(children: Token[] | null, splitMedia: boolean, {address, allowedMentions, pictureSizes, table}: Reading): Piece[] {
  let current = new Inlines();
  const pieces: Piece[] = [current];
  const marks: DocMark[][] = [[]];
  let links = 0;
  for (const [index, token] of (children ?? []).entries()) {
    const top = marks.at(-1)!;
    const sizes = pictureSizes && children![index - 1]?.type === 'image';
    switch (token.type) {
      case 'text': case 'text_special':
        if (table && token.markup === '\\|') {current.text('\\|', top); break;}
        text(current, sizes ? token.content.replace(trailingSize, '') : token.content, top, links > 0, allowedMentions); break;
      case 'literal_tag': current.text(token.content, top); break;
      case 'softbreak': lineEnd(current); current.node({type: 'hardBreak'}); break;
      case 'hardbreak': current.node({type: 'hardBreak'}); break;
      case 'em_open': marks.push(withMark(top, {type: 'em'})); break;
      case 'strong_open': marks.push(withMark(top, {type: 'strong'})); break;
      case 'link_open': {
        const target = address?.(token.attrGet('href') ?? '');
        marks.push(link(top, typeof target === 'string' ? target : token.attrGet('href') ?? '', token.attrGet('title')));
        links++;
        break;
      }
      case 'em_close': case 'strong_close': marks.pop(); break;
      case 'link_close': marks.pop(); links--; break;
      case 'code_inline': current.text(token.content, withMark(top, {type: 'code'})); break;
      case 'image': {
        const alt = cleanText(plain(token.children));
        const target = address?.(token.attrGet('src') ?? '', {alt}) ?? token.attrGet('src') ?? '';
        if (typeof target !== 'string') {
          current.text(target.text, top);
          break;
        }
        const src = target;
        const file = splitMedia ? attachmentPath.exec(src)?.[1] : undefined;
        if (file) {
          const media: DocMedia = {type: 'media', attrs: {type: 'file', id: file.toLowerCase(), ...(alt.trim() ? {alt: truncate(alt, 255)} : {})}};
          current = new Inlines();
          pieces.push(media, current);
          break;
        }
        current.text(alt || (safeHref(src) ? src : ''), link(top, src, token.attrGet('title')));
        break;
      }
    }
  }
  return pieces;
}

function lineEnd(out: Inlines) {
  const last = out.items.at(-1);
  if (last?.type !== 'text' || last.marks?.some((mark) => mark.type === 'code')) return;
  last.text = last.text.replace(/[ \t]+$/, '');
  if (!last.text) out.items.pop();
}

function text(out: Inlines, value: string, marks: DocMark[], linked: boolean, allowedMentions?: Set<string>) {
  if (linked || !value.includes('@[')) return out.text(value, marks);
  let offset = 0;
  for (const match of value.matchAll(mentionToken)) {
    const id = match[2]!.toLowerCase();
    const kind = match[1] ? 'team' as const : undefined;
    if (allowedMentions && !allowedMentions.has(mentionKey({id, kind}))) continue;
    if (match.index > offset) out.text(value.slice(offset, match.index), marks);
    out.node({type: 'mention', attrs: kind ? {id, kind} : {id}});
    offset = match.index + match[0].length;
  }
  if (offset < value.length) out.text(value.slice(offset), marks);
}

function link(marks: DocMark[], url: string, title?: string | null) {
  const href = safeHref(url);
  if (!href || marks.some((mark) => mark.type === 'link')) return marks;
  const clean = title ? truncate(cleanText(title), 512) : '';
  return withMark(marks, {type: 'link', attrs: clean ? {href, title: clean} : {href}});
}

function parse(source: string, reading: MarkdownReading): Loose[] {
  try {
    // The legacy mention scanner treats HTML blocks as literal. Use its
    // results when a source can contain both tags and mention tokens.
    const allowedMentions = source.includes('@[') && /<(?:[a-z]|\/[a-z]|!)/i.test(source)
      ? new Set(addedMentionReferences(source).map(mentionKey)) : undefined;
    return blocks(parser.parse(source, {pictureSizes: reading.pictureSizes}), {...reading, allowedMentions});
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    const content = new Inlines();
    content.text(source);
    return [{type: 'paragraph', ...(content.empty ? {} : {content: content.items})}];
  }
}

export function markdownToDocument(markdown: string, reading: MarkdownReading = {}): RichDocument {
  return {type: 'doc', version: documentVersion, content: fitBlocks(parse(markdown, reading))};
}
