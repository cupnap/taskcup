import { documentVersion, type DocBlock, type DocInline, type DocMark, type DocTaskList, type DocText, type PanelType, type RichDocument } from './model';
import { safeHref } from './href';
import { documentToText } from './text';
import { isoDate } from './walk';
import { blockMacro, listLine, ruleLine } from './wiki-blocks';
import { isAlnum, isSpace, markOf, unbounded } from './wiki-inline';
import { emoticons, panelColors } from './wiki-palette';

type Mode = {line: boolean; table?: boolean; link?: boolean};

const wrapperOf = (mark: DocMark) => mark.type === 'subsup' ? (mark.attrs.type === 'sup' ? '^' : '~')
  : Object.entries(markOf).find(([token, value]) => token.length === 1 && value.type === mark.type)?.[0];
const emoticonOf = new Map(emoticons.map(([wiki, shortName]) => [shortName, wiki]));
const panelMacros: Record<PanelType, [string, string]> = {
  info: ['{info}', '{info}'], note: ['{note}', '{note}'], warning: ['{warning}', '{warning}'], success: ['{tip}', '{tip}'],
  error: ['{panel:bgColor=' + panelColors.error + '}', '{panel}'],
};
const punctuation = /[!-/:-@[-`{-~]/;

// Decided right to left: whether a delimiter opens depends on the character written after it, escapes included.
function escapeText(text: string, mode: Mode, before: string, after: string, open: readonly string[] = []) {
  const out: string[] = new Array(text.length);
  for (let index = text.length - 1; index >= 0; index--) {
    const char = text[index]!;
    const previous = index ? text[index - 1] : before;
    const next = index + 1 < text.length ? out[index + 1]![0] : after;
    const opens = (token: string) => {
      const first = token.length === 1 ? next : (index + 2 < text.length ? out[index + 2]![0] : after);
      return !!first && !isSpace(first) && first !== token[0] && (unbounded.has(token) || !isAlnum(previous));
    };
    const closes = open.includes(char) && !isSpace(previous) && (unbounded.has(char) || !isAlnum(next));
    let escaped = false;
    if (char === '\\') out[index] = next && (next === '\\' || punctuation.test(next)) ? '&#92;' : '\\';
    else if (char === '[' || char === '{' || (char === '|' && mode.table) || (char === '&' && next === '#')) escaped = true;
    else if (char === '}') escaped = !index && before === '}';
    else if (char === '!') escaped = !!next && !isSpace(next) && !isAlnum(previous);
    else if (markOf[char]) escaped = opens(char) || closes;
    else if (char === '?') escaped = next === '?' && opens('??');
    else if ('(:;'.includes(char) && !isAlnum(previous) && emoticons.some(([wiki]) => text.startsWith(wiki, index))) escaped = true;
    else if (char === ':') escaped = !mode.link && /https?$/.test(text.slice(Math.max(0, index - 5), index)) && text.startsWith('//', index + 1);
    out[index] ??= escaped ? '\\' + char : char;
  }
  return out.join('');
}

function escapeLines(text: string) {
  return text.split('\n').map((line) => {
    const lead = /^\s*/.exec(line)![0];
    const rest = line.slice(lead.length);
    if (/^(h[1-6]|bq)\./.test(rest)) return lead + rest.replace('.', '\\.');
    if (listLine.test(rest) || ruleLine.test(rest) || rest.startsWith('|') || blockMacro.test(rest)) return lead + '\\' + rest;
    return line;
  }).join('\n');
}

const linkOf = (node: DocInline | undefined) => node?.type === 'text' ? node.marks?.find((mark) => mark.type === 'link') : undefined;
const sameLink = (a: DocMark | undefined, b: DocMark | undefined) => JSON.stringify(a) === JSON.stringify(b);

const urlText = /^https?:\/\/[^\s[\]{}|<>"'`\\]+$/;
function bareUrl(text: string, href: string, before: string, next: DocInline | undefined) {
  const ends = !next || next.type === 'hardBreak' || next.type === 'mention' || next.type === 'mediaInline'
    || (next.type === 'text' && !next.marks?.length && /^[.,;:!?)]*(?:\s|$)/.test(next.text));
  return ends && urlText.test(text) && !/[.,;:!?)]$/.test(text) && safeHref(text) === href && !isAlnum(before);
}

function firstChar(node: DocInline | undefined, inLink = false) {
  if (!node) return '';
  if (node.type !== 'text' || node.marks?.some((mark) => !inLink || mark.type !== 'link')) return '{';
  return node.text[0]!;
}

function textWiki(node: DocText, mode: Mode, before: string, after: string) {
  const marks = (node.marks ?? []).filter((mark) => mark.type !== 'link');
  if (marks.some((mark) => mark.type === 'code')) return '{{' + node.text + '}}';
  const color = marks.find((mark) => mark.type === 'textColor');
  const wrappers = marks.flatMap((mark) => wrapperOf(mark) ?? []);
  if (!wrappers.length && !color) return escapeText(node.text, mode, before, after);
  const [, lead, core, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(node.text)!;
  if (!core) return escapeText(node.text, mode, before, after);
  const simple = (!(lead || before) || !isAlnum(lead ? ' ' : before)) && (!(trail || after) || !isAlnum(trail ? ' ' : after))
    && !markOf[core[0]!] && !markOf[core.at(-1)!];
  const open = wrappers.map((token) => simple ? token : '{' + token + '}');
  const [inside, outside] = open.length ? ['*', '*'] : ['}', '{'];
  const inner = escapeText(core, mode, inside, outside, simple ? wrappers : []);
  let out = open.join('') + inner + [...open].reverse().join('');
  if (color?.type === 'textColor') out = '{color:' + color.attrs.color + '}' + out + '{color}';
  return escapeText(lead ?? '', mode, before, '') + out + escapeText(trail ?? '', mode, '', after);
}

function inlineWiki(content: DocInline[] | undefined, mode: Mode) {
  const items = content ?? [];
  let out = '';
  for (let index = 0; index < items.length; index++) {
    const node = items[index]!;
    const before = out.at(-1) ?? '';
    const link = linkOf(node);
    if (link?.type === 'link') {
      let end = index;
      while (end < items.length && sameLink(linkOf(items[end]), link)) end++;
      const start = index;
      index = end - 1;
      const single = end - start === 1 ? node as DocText : undefined;
      if (single && !link.attrs.title && single.marks!.length === 1 && bareUrl(single.text, link.attrs.href, before, items[end])) {
        out += single.text;
        continue;
      }
      let label = '';
      const inLink = {...mode, link: true};
      for (let at = start; at < end; at++)
        label += textWiki(items[at] as DocText, inLink, label.at(-1) ?? '[', (at + 1 < end ? firstChar(items[at + 1], true) : ']')).replace(/[|\]]/g, '\\$&');
      const href = link.attrs.href.replace(/[|[\]]/g, encodeURIComponent);
      out += '[' + label + '|' + href + (link.attrs.title ? '|' + link.attrs.title.replace(/[|\]]/g, ' ') : '') + ']';
      continue;
    }
    switch (node.type) {
      case 'text': out += textWiki(node, mode, before, firstChar(items[index + 1])); break;
      case 'hardBreak': {
        const inside = index > 0 && index < items.length - 1 && items[index - 1]!.type !== 'hardBreak' && items[index + 1]!.type !== 'hardBreak';
        out += mode.line || !inside ? '\\\\' : '\n';
        break;
      }
      case 'mention': out += '[~' + (node.attrs.kind === 'team' ? 'team' : 'accountid') + ':' + node.attrs.id + ']'; break;
      case 'emoji': out += emoticonOf.get(node.attrs.shortName) ?? escapeText(node.attrs.text ?? node.attrs.shortName, mode, before, ''); break;
      case 'date': out += isoDate(node.attrs.timestamp); break;
      case 'status': out += escapeText(node.attrs.text, mode, before, firstChar(items[index + 1])); break;
      case 'mediaInline': out += '[^' + node.attrs.id + ']'; break;
    }
  }
  return out;
}

function listWiki(block: Extract<DocBlock, {type: 'bulletList' | 'orderedList'}>, prefix: string): string {
  const marker = prefix + (block.type === 'orderedList' ? '#' : '*');
  return block.content.map((item) => {
    const [first, ...rest] = item.content;
    const lines = [marker + ' ' + (first?.type === 'paragraph' ? inlineWiki(first.content, {line: true}) : '')];
    for (const child of first?.type === 'paragraph' ? rest : item.content) {
      if (child.type === 'bulletList' || child.type === 'orderedList') lines.push(listWiki(child, marker));
      else lines.push(child.type === 'paragraph' ? inlineWiki(child.content, {line: true}) : escapeText(blockText(child), {line: true}, '', ''));
    }
    return lines.join('\n');
  }).join('\n');
}

function taskWiki(list: DocTaskList, prefix: string): string {
  return list.content.map((item) => item.type === 'taskList' ? taskWiki(item, prefix + '*')
    : prefix + ' ' + (item.attrs.state === 'DONE' ? '☑ ' : '☐ ') + inlineWiki(item.content, {line: true})).join('\n');
}

function blockText(block: DocBlock) {
  return documentToText({type: 'doc', version: documentVersion, content: [block]}).replace(/\n/g, ' ');
}

function fenced(code: string, language?: string) {
  const [open, close] = language && !code.includes('{code}') ? ['{code:' + language + '}', '{code}']
    : code.includes('{noformat}') ? ['{code}', '{code}'] : ['{noformat}', '{noformat}'];
  return open + '\n' + code + '\n' + close;
}

function cellWiki(blocks: DocBlock[]) {
  return blocks.map((block) => block.type === 'paragraph' || block.type === 'heading'
    ? inlineWiki(block.content, {line: true, table: true}) : escapeText(blockText(block), {line: true, table: true}, '', '')).join('\\\\') || ' ';
}

function blockWiki(block: DocBlock): string {
  switch (block.type) {
    case 'paragraph': return escapeLines(inlineWiki(block.content, {line: false}));
    case 'heading': return 'h' + block.attrs.level + '. ' + inlineWiki(block.content, {line: true});
    case 'bulletList': case 'orderedList': return listWiki(block, '');
    case 'taskList': return taskWiki(block, '*');
    case 'blockquote': return '{quote}\n' + blocksWiki(block.content) + '\n{quote}';
    case 'codeBlock': return fenced((block.content ?? []).map((text) => text.text).join(''), block.attrs?.language);
    case 'rule': return '----';
    case 'panel': {
      const [open, close] = panelMacros[block.attrs.panelType];
      return open + '\n' + blocksWiki(block.content) + '\n' + close;
    }
    case 'expand': {
      const title = block.attrs?.title?.replace(/[{}|\n]/g, ' ');
      return (title ? '{expand:title=' + title + '}' : '{expand}') + '\n' + blocksWiki(block.content) + '\n{expand}';
    }
    case 'table': return block.content.map((row) => row.content.map((cell) => {
      const bar = cell.type === 'tableHeader' ? '||' : '|';
      return bar + cellWiki(cell.content);
    }).join('') + (row.content.at(-1)?.type === 'tableHeader' ? '||' : '|')).join('\n');
    case 'mediaSingle': return '!' + block.content[0].attrs.id + '!';
  }
}

function blocksWiki(blocks: DocBlock[]) {
  return blocks.map(blockWiki).join('\n\n');
}

export function documentToWiki(doc: RichDocument): string {
  return blocksWiki(doc.content);
}
