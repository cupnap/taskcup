import { mentionKey } from '../notification/mentions';
import { cellColors, highlightColors, panelTypes, documentTextColors, type DocBlock, type DocInline, type DocMark, type RenderContext, type RichDocument } from './model';
import { safeHref } from './href';
import { documentPalette } from './palette';
import { documentPanelLabel, isoDate, localDate } from './walk';

// externalImages embeds media from any safe address: an export to another tracker points to that tracker's own files.
export type HtmlContext = RenderContext & {mail?: boolean; origin?: string; externalImages?: boolean};

const entities: Record<string, string> = {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'};
const escape = (value: string) => value.replace(/[&<>"']/g, (char) => entities[char]!);
const attr = (name: string, value: string | number) => ' ' + name + '="' + escape(String(value)) + '"';
const palette = (value: unknown, colors: readonly string[]) => typeof value === 'string' && colors.includes(value) ? value : undefined;

const legacyPanelBackground = {info: '#deebff', note: '#eae6ff', warning: '#fffae6', success: '#e3fcef', error: '#ffebe6'} as const;
const legacyStatusBackground = {neutral: '#dfe1e6', purple: '#eae6ff', blue: '#deebff', red: '#ffebe6', yellow: '#fff0b3', green: '#e3fcef'} as const;
const panelBackground = {info: '#e5f1f5', note: '#f2eaf5', warning: '#f8efd6', success: '#e0f2e7', error: '#f8e8e4'} as const;
const statusBackground = {neutral: '#e6eeed', purple: '#f0e9f4', blue: '#e4f0f8', red: '#f9e9e4', yellow: '#f6edd1', green: '#e3f1e4'} as const;
const statusText = {neutral: '#445e5b', purple: '#623b78', blue: '#275775', red: '#903f38', yellow: '#6b5014', green: '#265c3f'} as const;
const mailStyles = {
  code: 'background:#edf1ee;border-radius:4px;padding:8px 12px;font-family:monospace;white-space:pre-wrap;',
  inlineCode: 'background:#edf1ee;border-radius:3px;padding:0 3px;font-family:monospace;',
  quote: 'border-left:3px solid #dbe0e6;margin:6px 0;padding-left:12px;color:#47574f;',
  table: 'border-collapse:collapse;',
  cell: 'border:1px solid #dbe0e6;padding:4px 8px;vertical-align:top;',
  mention: 'background:#e5f1eb;border-radius:10px;padding:0 4px;',
};

function href(value: string, context: HtmlContext) {
  const safe = safeHref(value);
  if (!safe) return null;
  if (context.mail && context.origin && (safe.startsWith('/') || safe.startsWith('#'))) return context.origin.replace(/\/$/, '') + safe;
  return safe;
}

function markOpen(mark: DocMark, context: HtmlContext) {
  switch (mark.type) {
    case 'strong': return ['<strong>', '</strong>'];
    case 'em': return ['<em>', '</em>'];
    case 'underline': return ['<u>', '</u>'];
    case 'strike': return ['<s>', '</s>'];
    case 'code': return ['<code' + (context.mail ? attr('style', mailStyles.inlineCode) : '') + '>', '</code>'];
    case 'subsup': return mark.attrs.type === 'sub' ? ['<sub>', '</sub>'] : ['<sup>', '</sup>'];
    case 'link': {
      const target = href(mark.attrs.href, context);
      if (!target) return ['', ''];
      return ['<a' + attr('href', target) + (mark.attrs.title ? attr('title', mark.attrs.title) : '') +
        ' rel="noopener noreferrer nofollow" target="_blank">', '</a>'];
    }
    case 'textColor': {
      const color = palette(mark.attrs.color, documentTextColors);
      return color ? ['<span class="doc-color"' + attr('style', 'color:' + color + ';') + '>', '</span>'] : ['', ''];
    }
    case 'backgroundColor': {
      const color = palette(mark.attrs.color, highlightColors);
      return color ? ['<span class="doc-highlight"' + attr('style', 'background-color:' + color + ';') + '>', '</span>'] : ['', ''];
    }
  }
}

function imageHtml(id: string, context: HtmlContext, alt?: string, width?: number) {
  const info = context.media?.(id);
  const src = info?.url && !context.mail && info.contentType?.startsWith('image/') ? safeHref(info.url) : null;
  if (!src || !(src.startsWith('/api/') || context.externalImages)) return null;
  return '<img' + attr('src', src) + attr('alt', alt ?? info!.name) + (width ? attr('width', width + '%') : '') + '>';
}

function mediaLink(id: string, context: HtmlContext) {
  const media = context.media?.(id);
  if (!media) return '<span class="doc-media-missing">📎 …</span>';
  const label = '📎 ' + escape(media.name);
  const target = media.url && href(media.url, context);
  return target ? '<a' + attr('href', target) + ' rel="noopener noreferrer nofollow" target="_blank">' + label + '</a>' : label;
}

function inlineHtml(content: DocInline[] | undefined, context: HtmlContext) {
  let out = '';
  for (const node of content ?? []) {
    switch (node.type) {
      case 'text': {
        const wrappers = (node.marks ?? []).map((mark) => markOpen(mark, context));
        out += wrappers.map(([open]) => open).join('') + escape(node.text) + wrappers.map(([, close]) => close).reverse().join('');
        break;
      }
      case 'hardBreak': out += '<br>'; break;
      case 'mention': {
        const name = context.mentionName?.(mentionKey(node.attrs));
        out += '<span class="doc-mention"' + (context.mail ? attr('style', mailStyles.mention) : '') + '>@' + escape(name ?? '…') + '</span>';
        break;
      }
      case 'emoji': out += '<span class="doc-emoji"' + attr('title', node.attrs.shortName) + '>' + escape(node.attrs.text ?? node.attrs.shortName) + '</span>'; break;
      case 'date': {
        const iso = isoDate(node.attrs.timestamp);
        out += '<time' + attr('datetime', iso) + '>' + escape(localDate(node.attrs.timestamp, context.language, context.formatDate)) + '</time>';
        break;
      }
      case 'status': {
        const {color, palette: statusPalette} = node.attrs;
        const isCurrent = statusPalette === documentPalette;
        const background = (isCurrent ? statusBackground : legacyStatusBackground)[color];
        const ink = isCurrent ? 'color:' + statusText[color] + ';' : '';
        const style = context.mail ? attr('style', 'background:' + background + ';' + ink + 'border-radius:3px;padding:0 4px;font-size:12px;font-weight:700;') : '';
        const className = 'doc-status doc-status-' + color + (isCurrent ? ' doc-palette-taskcup' : '');
        out += '<span' + attr('class', className) + style + '>' + escape(node.attrs.text) + '</span>';
        break;
      }
      case 'mediaInline': out += (context.externalImages && imageHtml(node.attrs.id, context)) || mediaLink(node.attrs.id, context); break;
    }
  }
  return out;
}

function cellAttrs(attrs: {colspan?: number; rowspan?: number; background?: string} | undefined, context: HtmlContext) {
  const background = palette(attrs?.background, cellColors);
  const style = (context.mail ? mailStyles.cell : '') + (background ? 'background-color:' + background + ';' : '');
  return (attrs?.colspan && attrs.colspan > 1 ? attr('colspan', attrs.colspan) : '') +
    (attrs?.rowspan && attrs.rowspan > 1 ? attr('rowspan', attrs.rowspan) : '') + (style ? attr('style', style) : '');
}

function blockHtml(block: DocBlock, context: HtmlContext): string {
  const blocks = (children: DocBlock[]) => children.map((child) => blockHtml(child, context)).join('');
  switch (block.type) {
    case 'paragraph': return '<p>' + inlineHtml(block.content, context) + '</p>';
    case 'heading': {
      const level = Math.min(6, Math.max(1, Math.trunc(Number(block.attrs.level)) || 1));
      return '<h' + level + '>' + inlineHtml(block.content, context) + '</h' + level + '>';
    }
    case 'bulletList': return '<ul>' + block.content.map((item) => '<li>' + blocks(item.content) + '</li>').join('') + '</ul>';
    case 'orderedList': {
      const start = block.attrs?.order ?? 1;
      return '<ol' + (start !== 1 ? attr('start', start) : '') + '>' + block.content.map((item) => '<li>' + blocks(item.content) + '</li>').join('') + '</ol>';
    }
    case 'taskList': return '<ul class="doc-tasks"' + (context.mail ? attr('style', 'list-style:none;padding-left:4px;') : '') + '>' +
      block.content.map((item) => item.type === 'taskList' ? '<li>' + blockHtml(item, context) + '</li>'
        : '<li class="doc-task"' + attr('data-state', item.attrs.state) + '><span class="doc-task-box">' +
          (item.attrs.state === 'DONE' ? '☑' : '☐') + '</span> ' + inlineHtml(item.content, context) + '</li>').join('') + '</ul>';
    case 'codeBlock': {
      const code = (block.content ?? []).map((text) => text.text).join('');
      const language = block.attrs?.language ? attr('class', 'language-' + block.attrs.language) : '';
      return '<pre class="doc-code"' + (context.mail ? attr('style', mailStyles.code) : '') + '><code' + language + '>' + escape(code) + '</code></pre>';
    }
    case 'rule': return '<hr>';
    case 'blockquote': return '<blockquote' + (context.mail ? attr('style', mailStyles.quote) : '') + '>' + blocks(block.content) + '</blockquote>';
    case 'panel': {
      const type = panelTypes.includes(block.attrs.panelType) ? block.attrs.panelType : 'info';
      const isCurrent = block.attrs.palette === documentPalette;
      const background = (isCurrent ? panelBackground : legacyPanelBackground)[type];
      const style = context.mail ? attr('style', 'background:' + background + ';border-radius:4px;padding:8px 12px;margin:6px 0;') : '';
      const className = 'doc-panel doc-panel-' + type + (isCurrent ? ' doc-palette-taskcup' : '');
      return '<div' + attr('class', className) + style + '>' +
        (context.mail ? '<strong>' + escape(documentPanelLabel(type, context)) + '</strong>' : '') + blocks(block.content) + '</div>';
    }
    case 'expand': {
      const title = escape(block.attrs?.title ?? '');
      return context.mail
        ? '<div class="doc-expand"><strong>▸ ' + title + '</strong>' + blocks(block.content) + '</div>'
        : '<details class="doc-expand"><summary>' + title + '</summary>' + blocks(block.content) + '</details>';
    }
    case 'table': return '<table class="doc-table"' + (context.mail ? attr('style', mailStyles.table) : '') + '><tbody>' + block.content.map((row) =>
      '<tr>' + row.content.map((cell) => {
        const tag = cell.type === 'tableHeader' ? 'th' : 'td';
        return '<' + tag + cellAttrs(cell.attrs, context) + '>' + blocks(cell.content) + '</' + tag + '>';
      }).join('') + '</tr>').join('') + '</tbody></table>';
    case 'mediaSingle': {
      const media = block.content[0].attrs;
      const image = imageHtml(media.id, context, media.alt, block.attrs?.width);
      return image ? '<figure class="doc-media">' + image + '</figure>' : '<p class="doc-media">' + mediaLink(media.id, context) + '</p>';
    }
  }
}

export function documentToHtml(doc: RichDocument, context: HtmlContext = {}) {
  return doc.content.map((block) => blockHtml(block, context)).join('');
}
