import type { DocInline, DocMark, DocText } from './model';

const markOrder: DocMark['type'][] = ['link', 'strong', 'em', 'underline', 'strike', 'subsup', 'textColor', 'backgroundColor', 'code'];
const replaceable = new Set<DocMark['type']>(['subsup', 'textColor', 'backgroundColor']);

export function cleanText(value: string) {
  return value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]|\p{Cs}/gu, '�');
}

export function truncate(value: string, max: number) {
  const cut = value.slice(0, max);
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
}

export function withMark(marks: DocMark[], mark: DocMark): DocMark[] {
  const coded = marks.some((existing) => existing.type === 'code');
  if (mark.type === 'code') return coded ? marks : [...marks.filter((existing) => existing.type === 'link'), mark];
  if (coded && mark.type !== 'link') return marks;
  const same = marks.find((existing) => existing.type === mark.type);
  if (same && !replaceable.has(mark.type)) return marks;
  return [...marks.filter((existing) => existing !== same), mark].sort((a, b) => markOrder.indexOf(a.type) - markOrder.indexOf(b.type));
}

export class Inlines {
  readonly items: DocInline[] = [];
  private lastKey = '';

  text(value: string, marks: readonly DocMark[] = []) {
    const clean = cleanText(value);
    const code = marks.some((mark) => mark.type === 'code');
    const lines = code ? [clean.replace(/\n/g, ' ')] : clean.split('\n');
    lines.forEach((line, index) => {
      if (index) this.node({type: 'hardBreak'});
      if (line) this.run(line, marks);
    });
  }

  node(node: Exclude<DocInline, DocText>) {
    this.items.push(node);
    this.lastKey = '';
  }

  get empty() {
    return !this.items.length;
  }

  private run(text: string, marks: readonly DocMark[]) {
    const key = marks.length ? JSON.stringify(marks) : '-';
    const last = this.items.at(-1);
    if (last?.type === 'text' && this.lastKey === key) {
      last.text += text;
      return;
    }
    this.items.push(marks.length ? {type: 'text', text, marks: [...marks]} : {type: 'text', text});
    this.lastKey = key;
  }
}

export function trimInlines(items: DocInline[], start: boolean, end: boolean) {
  const out = [...items];
  const edge = (index: number, strip: (text: string) => string) => {
    while (out.length) {
      const at = index < 0 ? out.length - 1 : 0;
      const node = out[at]!;
      if (node.type === 'hardBreak') {
        out.splice(at, 1);
        continue;
      }
      if (node.type !== 'text') return;
      const text = strip(node.text);
      if (text) {
        out[at] = {...node, text};
        return;
      }
      out.splice(at, 1);
    }
  };
  if (start) edge(0, (text) => text.trimStart());
  if (end) edge(-1, (text) => text.trimEnd());
  return out;
}
