import { safeHref } from './href';
import { cleanText, Inlines, truncate, withMark } from './inline';
import type { DocInline, DocMark } from './model';
import { emoticons, nearestTextColor } from './wiki-palette';

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const issueKey = /^[A-Z][A-Z0-9_]*-\d+$/;
const alnum = /[\p{L}\p{N}]/u;
const space = /\s/;
const punctuation = /[!-/:-@[-`{-~]/;
const imageToken = /!([^\s!|][^!|\n]*?)(?:\|[^!\n]*)?!/y;
const urlToken = /https?:\/\/[^\s[\]{}|<>"'`\\]+/y;
const reference = /&#(?:(\d{1,7})|[xX]([\da-fA-F]{1,6}));/y;
const braceMark = /\{([*_\-+^~]|\?\?)\}/y;
const colorOpen = /\{color:([^{}\n]{0,40})\}/y;
const maxDepth = 12;

export const markOf: Record<string, DocMark> = {
  '*': {type: 'strong'}, '_': {type: 'em'}, '??': {type: 'em'}, '-': {type: 'strike'}, '+': {type: 'underline'},
  '^': {type: 'subsup', attrs: {type: 'sup'}}, '~': {type: 'subsup', attrs: {type: 'sub'}},
};
export const unbounded = new Set(['^', '~']);
const delimiters = Object.keys(markOf);

export const isAlnum = (char: string | undefined) => !!char && alnum.test(char);
export const isSpace = (char: string | undefined) => !char || space.test(char);
const escaped = (source: string, index: number) => {
  let count = 0;
  while (source[index - count - 1] === '\\') count++;
  return count % 2 === 1;
};

// Inline wiki markup of one block. Marks follow Jira: an opening delimiter after a non-word character and before
// a non-space, a closing one after a non-space and before a non-word character, both on the same line.
export class WikiInline {
  private readonly closers = new Map<string, number[]>();
  private readonly lineEnds: Int32Array;
  private readonly found = new Map<string, {from: number; at: number}>();

  constructor(private readonly source: string) {
    this.lineEnds = new Int32Array(source.length + 1);
    let end = source.length;
    for (let index = source.length; index >= 0; index--) {
      if (source[index] === '\n') end = index;
      this.lineEnds[index] = end;
    }
    for (const token of delimiters) this.closers.set(token, []);
    for (let index = 1; index < source.length; index++) {
      for (const token of delimiters) {
        if (!source.startsWith(token, index) || escaped(source, index) || isSpace(source[index - 1])) continue;
        if (!unbounded.has(token) && isAlnum(source[index + token.length])) continue;
        this.closers.get(token)!.push(index);
      }
    }
  }

  static parse(source: string): DocInline[] {
    const out = new Inlines();
    new WikiInline(source).parse(out, 0, source.length, [], 0);
    return out.items;
  }

  private find(token: string, from: number) {
    const cached = this.found.get(token);
    if (cached && cached.from <= from && (cached.at < 0 || cached.at >= from)) return cached.at;
    let at = this.source.indexOf(token, from);
    while (at > 0 && escaped(this.source, at)) at = this.source.indexOf(token, at + 1);
    this.found.set(token, {from, at});
    return at;
  }

  private closer(token: string, from: number, limit: number) {
    const list = this.closers.get(token)!;
    let low = 0;
    let high = list.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (list[middle]! < from) low = middle + 1;
      else high = middle;
    }
    const at = list[low];
    return at !== undefined && at < limit ? at : -1;
  }

  parse(out: Inlines, start: number, end: number, marks: DocMark[], depth: number, linked = false): void {
    const source = this.source;
    let literal = start;
    let index = start;
    const flush = (to: number) => {
      if (to > literal) out.text(source.slice(literal, to), marks);
    };
    const take = (to: number, next: number) => {
      flush(to);
      literal = next;
      index = next;
    };
    while (index < end) {
      const char = source[index]!;
      const lineEnd = Math.min(end, this.lineEnds[index]!);
      const previous = index > 0 ? source[index - 1] : undefined;
      if (char === '\\') {
        if (source[index + 1] === '\\' && index + 1 < end) {
          flush(index);
          out.node({type: 'hardBreak'});
          literal = index = index + 2;
        } else if (index + 1 < end && punctuation.test(source[index + 1]!)) {
          take(index, index + 1);
          index++;
        } else index++;
        continue;
      }
      if (char === '&' && this.reference(out, index, end, marks, flush)) {
        literal = index = reference.lastIndex;
        continue;
      }
      if (char === '{') {
        const next = this.brace(out, index, end, lineEnd, marks, depth, linked, flush);
        if (next > index) {
          literal = index = next;
          continue;
        }
      }
      if (char === '[') {
        const close = this.find(']', index + 1);
        if (close > index + 1 && close < lineEnd) {
          flush(index);
          this.bracket(out, index + 1, close, marks, depth);
          literal = index = close + 1;
          continue;
        }
      }
      if (char === '!' && !isAlnum(previous)) {
        imageToken.lastIndex = index;
        const image = imageToken.exec(source);
        if (image && imageToken.lastIndex <= lineEnd && (uuid.test(image[1]!) || /[.:/]/.test(image[1]!))) {
          flush(index);
          this.image(out, image[1]!.trim(), marks);
          literal = index = imageToken.lastIndex;
          continue;
        }
      }
      if ((char === '(' || char === ':' || char === ';') && !isAlnum(previous)) {
        const emoticon = emoticons.find(([wiki]) => source.startsWith(wiki, index) && index + wiki.length <= end
          && !(/[A-Z]$/.test(wiki) && isAlnum(source[index + wiki.length])));
        if (emoticon) {
          flush(index);
          out.node({type: 'emoji', attrs: {shortName: emoticon[1], text: emoticon[2]}});
          literal = index = index + emoticon[0].length;
          continue;
        }
      }
      if (char === 'h' && !linked && !isAlnum(previous) && (source.startsWith('http://', index) || source.startsWith('https://', index))) {
        urlToken.lastIndex = index;
        const url = urlToken.exec(source)?.[0].replace(/[.,;:!?)]+$/, '');
        const href = url && index + url.length <= end && url.length > 8 ? safeHref(url) : null;
        if (url && href) {
          flush(index);
          out.text(url, withMark(marks, {type: 'link', attrs: {href}}));
          literal = index = index + url.length;
          continue;
        }
      }
      const token = char === '?' ? (source[index + 1] === '?' ? '??' : '') : markOf[char] ? char : '';
      if (token && depth < maxDepth && (unbounded.has(token) || !isAlnum(previous))) {
        const first = source[index + token.length];
        const close = first && !isSpace(first) && first !== char ? this.closer(token, index + token.length + 1, lineEnd) : -1;
        if (close > 0) {
          flush(index);
          this.parse(out, index + token.length, close, withMark(marks, markOf[token]!), depth + 1, linked);
          literal = index = close + token.length;
          continue;
        }
      }
      index++;
    }
    flush(end);
  }

  private reference(out: Inlines, index: number, end: number, marks: DocMark[], flush: (to: number) => void) {
    reference.lastIndex = index;
    const match = reference.exec(this.source);
    if (!match || reference.lastIndex > end) return false;
    const code = match[1] ? Number(match[1]) : parseInt(match[2]!, 16);
    if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) || code < 0x20) return false;
    flush(index);
    out.text(String.fromCodePoint(code), marks);
    return true;
  }

  private brace(out: Inlines, index: number, end: number, lineEnd: number, marks: DocMark[], depth: number, linked: boolean,
    flush: (to: number) => void): number {
    const source = this.source;
    if (source[index + 1] === '{') {
      let close = source.indexOf('}}', index + 2);
      while (close >= 0 && source[close + 2] === '}' && close + 3 <= lineEnd) close++;
      if (close <= index + 2 || close + 2 > lineEnd) return index;
      flush(index);
      out.text(source.slice(index + 2, close), withMark(marks, {type: 'code'}));
      return close + 2;
    }
    if (depth >= maxDepth) return index;
    braceMark.lastIndex = index;
    const mark = braceMark.exec(source);
    if (mark) {
      const close = this.find(mark[0], braceMark.lastIndex);
      if (close <= braceMark.lastIndex || close > lineEnd) return index;
      flush(index);
      this.parse(out, braceMark.lastIndex, close, withMark(marks, markOf[mark[1]!]!), depth + 1, linked);
      return close + mark[0].length;
    }
    colorOpen.lastIndex = index;
    const color = colorOpen.exec(source);
    if (!color) return index;
    const close = this.find('{color}', colorOpen.lastIndex);
    if (close < 0 || close + 7 > end) return index;
    flush(index);
    const palette = nearestTextColor(color[1]!);
    this.parse(out, colorOpen.lastIndex, close, palette ? withMark(marks, {type: 'textColor', attrs: {color: palette}}) : marks, depth + 1, linked);
    return close + 7;
  }

  private bracket(out: Inlines, start: number, end: number, marks: DocMark[], depth: number) {
    const source = this.source;
    const content = source.slice(start, end);
    if (content[0] === '~') {
      const [, prefix, account] = /^~(accountid|team):([\da-f-]{36})$/i.exec(content) ?? [];
      if (account && uuid.test(account)) out.node({type: 'mention', attrs: prefix!.toLowerCase() === 'team'
        ? {id: account.toLowerCase(), kind: 'team'} : {id: account.toLowerCase()}});
      else out.text('@' + content.slice(1).replace(/^accountid:/i, ''), marks);
      return;
    }
    if (content[0] === '^') {
      const name = content.slice(1).trim();
      if (uuid.test(name)) out.node({type: 'mediaInline', attrs: {type: 'file', id: name.toLowerCase()}});
      else out.text(name, marks);
      return;
    }
    const bars: number[] = [];
    for (let index = start; index < end && bars.length < 2; index++) if (source[index] === '|' && !escaped(source, index)) bars.push(index);
    const labelEnd = bars[0] ?? end;
    const url = cleanText(bars.length ? source.slice(bars[0]! + 1, bars[1] ?? end) : content).trim();
    const title = bars[1] !== undefined ? truncate(cleanText(source.slice(bars[1] + 1, end)).trim(), 512) : '';
    const href = issueKey.test(url) ? '/browse/' + url : safeHref(url);
    const linkMarks = href ? withMark(marks, {type: 'link', attrs: title ? {href, title} : {href}}) : marks;
    if (!bars.length && !href) out.text('[' + content + ']', marks);
    else if (bars.length && source.slice(start, labelEnd).trim()) this.parse(out, start, labelEnd, linkMarks, depth + 1, true);
    else out.text(url, linkMarks);
  }

  private image(out: Inlines, name: string, marks: DocMark[]) {
    if (uuid.test(name)) {
      out.node({type: 'mediaInline', attrs: {type: 'file', id: name.toLowerCase()}});
      return;
    }
    const href = /^(https?:|\/)/i.test(name) ? safeHref(name) : null;
    out.text(name, href ? withMark(marks, {type: 'link', attrs: {href}}) : marks);
  }
}
