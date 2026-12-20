import MarkdownIt from 'markdown-it';
import { readPictureSizes, trailingSize } from './markdown-picture-size';
import { codeText, linkAddress, MarkupInventory, type FullAddress } from './markup-inventory';

type Token = ReturnType<MarkdownIt['parse']>[number];

const parser = new MarkdownIt('default', {html: true});
parser.validateLink = () => true;
readPictureSizes(parser);
const parse = (source: string) => parser.parse(source, {pictureSizes: true});
const blocks: Record<string, string> = {blockquote_open: 'quote', table_open: 'table', th_open: 'cell', td_open: 'cell'};
const inlines: Record<string, string> = {strong_open: 'strong', em_open: 'em', s_open: 'strike'};
// Markup trackers add to Markdown: footnotes, alerts, wiki links, checklist items, collapsed sections and Azure DevOps mentions. An escaped one is plain text.
const extensions: [string, RegExp][] = [['footnote', /(?<!\\)\[\^[^\]\s\\]+\]/gu], ['alert', /^\[![A-Za-z]+\]/gu], ['wiki-link', /(?<!\\)\[\[[^\]\\]+\]\]/gu],
  ['task', /^\[[ xX]\](?=\s|$)/gu], ['collapse', /^\+{3}\s/gmu],
  ['mention', /(?<!\\)@<[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}>/giu]];
const tag = /<(!--|[a-z][a-z0-9-]*)/giu;

function html(found: MarkupInventory, text: string) {
  for (const [, name] of text.matchAll(tag)) found.add('html:' + name!.toLowerCase());
}

// Trackers draw these blocks. Any other language only colours the code.
const drawn = /^(?:mermaid|plantuml|puml|math|geojson|topojson|stl|dot|graphviz|json:table|suggestion)\b/iu;

function code(found: MarkupInventory, token: Token) {
  const text = codeText(token.content);
  found.add('code-block:' + text);
  const picture = drawn.exec(token.info.trim())?.[0];
  if (picture) found.add('drawn:' + picture.toLowerCase());
  found.write(text, true);
}

const closing = (type: string) => type.replace(/_open$/u, '_close');

function inline(found: MarkupInventory, tokens: readonly Token[], full?: FullAddress) {
  const open: {close: string; kind: string; from: ReturnType<MarkupInventory['mark']>}[] = [];
  for (const [index, token] of tokens.entries()) {
    const top = open.at(-1);
    if (top?.close === token.type) {
      found.cover(top.kind, top.from);
      open.pop();
    } else if (token.type === 'link_open' || inlines[token.type]) {
      const kind = inlines[token.type] ?? 'link:' + linkAddress(token.attrGet('href') ?? '', full);
      open.push({close: closing(token.type), kind, from: found.mark()});
      const title = token.attrGet('title');
      if (title) found.add('title:' + title);
    } else if (token.type === 'image') found.picture();
    else if (token.type === 'code_inline') {
      found.add('code');
      found.write(token.content, true);
    } else if (token.type === 'html_inline') html(found, token.content);
    else if (token.type === 'softbreak' || token.type === 'hardbreak') found.space();
    else found.write(tokens[index - 1]?.type === 'image' ? token.content.replace(trailingSize, '') : token.content);
  }
}

// A Markdown text as a tracker shows it, tables and HTML included.
export function markdownInventory(source: string, full?: FullAddress) {
  const found = new MarkupInventory();
  const tokens = parse(source);
  const lists: string[] = [];
  let cell = found.mark();
  const open: {close: string; level: number; kind: string; from: ReturnType<MarkupInventory['mark']>}[] = [];
  for (const [index, token] of tokens.entries()) {
    found.space();
    const top = open.at(-1);
    if (top?.close === token.type && top.level === token.level) {
      found.cover(top.kind, top.from);
      open.pop();
    }
    const kind = token.type === 'heading_open' ? 'heading:' + token.tag : blocks[token.type];
    if (token.type === 'td_close' || token.type === 'th_close') found.add('cell:' + found.since(cell));
    if (kind === 'cell') cell = found.mark();
    else if (kind === 'table') found.add(kind);
    else if (kind) open.push({close: closing(token.type), level: token.level, kind, from: found.mark()});
    if (token.type === 'bullet_list_open' || token.type === 'ordered_list_open') {
      lists.push(token.tag);
      const start = token.attrGet('start');
      if (start !== null) found.add('start:' + start);
    } else if (token.type === 'bullet_list_close' || token.type === 'ordered_list_close') lists.pop();
    else if (token.type === 'list_item_open') found.add('item:' + lists.at(-1) + ':' + lists.length);
    else if (token.type === 'hr') found.add('rule');
    else if (token.type === 'fence' || token.type === 'code_block') code(found, token);
    else if (token.type === 'html_block') html(found, token.content);
    if (token.type !== 'inline') continue;
    for (const [extension, pattern] of extensions) {
      const place = tokens[index - 2]?.type;
      if (extension === 'task' && place !== 'list_item_open' || extension === 'alert' && place !== 'blockquote_open') continue;
      for (const _match of token.content.matchAll(pattern)) found.add(extension);
    }
    inline(found, token.children ?? [], full);
  }
  return found;
}

// The addresses of the pictures a Markdown text shows. An example inside code shows none.
export function markdownPictures(source: string) {
  return parse(source).flatMap((token) => (token.children ?? []).flatMap((child) => child.type === 'image' ? [child.attrGet('src') ?? ''] : []));
}

// The HTML a Markdown text holds outside code.
export function markdownHtml(source: string) {
  return parse(source).flatMap((token) => token.type === 'html_block' ? [token.content]
    : (token.children ?? []).flatMap((child) => child.type === 'html_inline' ? [child.content] : [])).join('\n');
}
