import { mentionToken } from '../notification/mentions';
import { documentLimits, type DocBlock, type DocInline, type DocMark, type DocTaskList, type DocText, type RenderContext, type RichDocument } from './model';
import { safeHref } from './href';
import { typedCheckbox, typedTable, typedText } from './markdown-typed';
import { documentPanelLabel, isoDate } from './walk';

type Mode = {table?: boolean; typed?: boolean};

function escapeText(text: string, mode: Mode) {
  let out = text.replace(/[\\`*_[\]<>~]/g, '\\$&').replace(/!(?=\\\[)/g, '\\!').replace(/&(?=#?[a-zA-Z0-9]+;)/g, '\\&');
  if (mode.table) out = out.replace(/\|/g, '\\|');
  return mode.typed ? typedText(out) : out;
}

function escapeLineStart(line: string) {
  return line.replace(/^(\s*)([#>+=-]|\d+[.)])/, (_match, space: string, marker: string) => {
    const digits = /^\d+[.)]$/.test(marker);
    return space + (digits ? marker.slice(0, -1) + '\\' + marker.slice(-1) : '\\' + marker);
  });
}

function codeSpan(text: string) {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = '`'.repeat(longest + 1);
  const pad = text.startsWith('`') || text.endsWith('`') || /^ .* $/.test(text) ? ' ' : '';
  return fence + pad + text + pad + fence;
}

const wrappers: Partial<Record<DocMark['type'], string>> = {strong: '**', em: '_', strike: '~~'};

function wrapText(node: DocText, mode: Mode) {
  if (node.marks?.some((mark) => mark.type === 'code')) return codeSpan(node.text);
  const delimiters = (node.marks ?? []).flatMap((mark) => wrappers[mark.type] ?? []);
  const body = escapeText(node.text, mode);
  if (!delimiters.length || !body.trim()) return body;
  const [, lead, core, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(body)!;
  return lead + delimiters.join('') + core + [...delimiters].reverse().join('') + trail;
}

function destination(url: string, mode: Mode) {
  return url.replace(mode.table ? /[\\()<>&|]/g : /[\\()<>&]/g, '\\$&').replace(/\s/g, encodeURIComponent);
}

function linkTitle(title: string | undefined, mode: Mode) {
  if (!title) return '';
  const body = title.replace(mode.table ? /["\\&|]/g : /["\\&]/g, '\\$&').replace(/\r/g, '&#13;').replace(/\n/g, '&#10;');
  return ' "' + body + '"';
}

function linkOf(node: DocInline) {
  return node.type === 'text' ? node.marks?.find((mark) => mark.type === 'link') : undefined;
}

function inlineMarkdown(content: DocInline[] | undefined, context: RenderContext, place: Mode) {
  const mode = {...place, typed: context.typed};
  const parts: string[] = [];
  const items = content ?? [];
  for (let index = 0; index < items.length; index++) {
    const node = items[index]!;
    const link = linkOf(node);
    if (link?.type === 'link') {
      let label = '';
      while (index < items.length && JSON.stringify(linkOf(items[index]!)) === JSON.stringify(link))
        label += wrapText(items[index++] as DocText, mode);
      index--;
      const href = safeHref(link.attrs.href);
      const previous = parts.at(-1);
      if (href && previous && /(?:^|[^\\])(?:\\\\)*!$/.test(previous)) parts[parts.length - 1] = previous.slice(0, -1) + '\\!';
      parts.push(href ? '[' + label + '](' + destination(href, mode) + linkTitle(link.attrs.title, mode) + ')' : label);
      continue;
    }
    switch (node.type) {
      case 'text': parts.push(wrapText(node, mode)); break;
      case 'hardBreak': parts.push(mode.table ? ' ' : '\\\n'); break;
      case 'mention': parts.push(mentionToken(node.attrs.id, node.attrs.kind)); break;
      case 'emoji': parts.push(node.attrs.text ?? escapeText(node.attrs.shortName, mode)); break;
      case 'date': parts.push(isoDate(node.attrs.timestamp)); break;
      case 'status': parts.push(codeSpan(node.attrs.text)); break;
      case 'mediaInline': {
        const media = context.media?.(node.attrs.id);
        if (media) parts.push(media.url ? '[📎 ' + escapeText(media.name, mode) + '](' + destination(media.url, mode) + ')' : escapeText(media.name, mode));
        break;
      }
    }
  }
  const written = parts.join('').split('\n');
  const {lines, dashes} = mode.typed ? typedTable(written) : {lines: written, dashes: -1};
  return lines.map((line, index) => index === dashes ? line : escapeLineStart(line)).join('\n');
}

const prefix = (lines: string, first: string, rest = ' '.repeat(first.length)) =>
  lines.split('\n').map((line, index) => (index ? (line ? rest : '') : first) + line).join('\n');

function listItem(blocks: DocBlock[], marker: string, context: RenderContext) {
  const text = blocks.map((block) => blockMarkdown(block, context)).filter(Boolean).join('\n\n');
  return prefix(context.typed ? typedCheckbox(text) : text, marker);
}

function taskList(list: DocTaskList, context: RenderContext): string {
  return list.content.map((item) => item.type === 'taskList'
    ? prefix(taskList(item, context), '  ')
    : (item.attrs.state === 'DONE' ? '- [x] ' : '- [ ] ') + inlineMarkdown(item.content, context, {})).join('\n');
}

function fence(code: string, language?: string) {
  const longest = Math.max(2, ...[...code.matchAll(/`{3,}/g)].map((run) => run[0].length));
  const marks = '`'.repeat(longest + 1);
  return marks + (language ?? '') + '\n' + code + '\n' + marks;
}

function quote(text: string) {
  return text.split('\n').map((line) => line ? '> ' + line : '>').join('\n');
}

function tableMarkdown(block: Extract<DocBlock, {type: 'table'}>, context: RenderContext) {
  const rows = block.content.map((row) => row.content.flatMap((cell) => {
    const text = cell.content.map((child) => child.type === 'paragraph' || child.type === 'heading'
      ? inlineMarkdown(child.content, context, {table: true})
      : blockMarkdown(child, context).replace(/\n+/g, ' ').replace(/\|/g, '\\|')).join(' ').trim();
    return [text, ...Array.from({length: (cell.attrs?.colspan ?? 1) - 1}, () => '')];
  }));
  const width = rows.reduce((widest, row) => Math.max(widest, row.length), 0);
  const padded = rows.length * width <= documentLimits.maxTableCells;
  const line = (cells: string[], size = padded ? width : cells.length) =>
    '| ' + Array.from({length: size}, (_, index) => cells[index] ?? '').join(' | ') + ' |';
  return [line(rows[0]!, width), line(Array.from({length: width}, () => '---'), width), ...rows.slice(1).map((row) => line(row))].join('\n');
}

function blockMarkdown(block: DocBlock, context: RenderContext): string {
  switch (block.type) {
    case 'paragraph': return inlineMarkdown(block.content, context, {});
    case 'heading': return '#'.repeat(block.attrs.level) + ' ' + inlineMarkdown(block.content, context, {});
    case 'bulletList': return block.content.map((item) => listItem(item.content, '- ', context)).join('\n');
    case 'orderedList': {
      const start = block.attrs?.order ?? 1;
      return block.content.map((item, index) => listItem(item.content, start + index + '. ', context)).join('\n');
    }
    case 'taskList': return taskList(block, context);
    case 'codeBlock': return fence((block.content ?? []).map((text) => text.text).join(''), block.attrs?.language);
    case 'rule': return '---';
    case 'blockquote': return quote(blocksMarkdown(block.content, context));
    case 'panel': {
      const label = '**' + documentPanelLabel(block.attrs.panelType, context) + ':**';
      const [first, ...rest] = block.content;
      const head = first?.type === 'paragraph' ? label + ' ' + blockMarkdown(first, context) : label + '\n\n' + blockMarkdown(first!, context);
      return quote([head, ...rest.map((child) => blockMarkdown(child, context))].join('\n\n'));
    }
    case 'expand': return [...(block.attrs?.title ? ['**' + escapeText(block.attrs.title, {}) + '**'] : []), blocksMarkdown(block.content, context)].join('\n\n');
    case 'table': return tableMarkdown(block, context);
    case 'mediaSingle': {
      const media = block.content[0].attrs;
      const info = context.media?.(media.id);
      if (!info) return '';
      const alt = escapeText(media.alt ?? info.name, {});
      return info.url ? '![' + alt + '](' + destination(info.url, {}) + ')' : alt;
    }
  }
}

function blocksMarkdown(blocks: DocBlock[], context: RenderContext) {
  return blocks.map((block) => blockMarkdown(block, context)).filter((text) => text !== '').join('\n\n');
}

export function documentToMarkdown(doc: RichDocument, context: RenderContext = {}) {
  return blocksMarkdown(doc.content, context);
}
