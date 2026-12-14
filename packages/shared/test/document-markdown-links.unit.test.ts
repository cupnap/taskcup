import { describe, expect, test } from 'vitest';
import {
  checkDocument, documentToMarkdown, markdownToDocument, safeHref, type RenderContext, type RichDocument,
} from '../src/modules/document/schemas';

const attachment = '0b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b';
const doc = (...content: unknown[]) => ({type: 'doc', version: 1, content}) as RichDocument;
const linked = (href: string, title?: string) => doc({type: 'paragraph', content: [
  {type: 'text', text: 'Документ', marks: [{type: 'link', attrs: title ? {href, title} : {href}}]},
  {type: 'text', text: ' приложен к поставке'},
]});
const hrefOf = (document: RichDocument) => {
  const first = (document.content[0] as {content?: {marks?: {type: string; attrs?: {href?: string; title?: string}}[]}[]}).content?.[0];
  return first?.marks?.find((mark) => mark.type === 'link')?.attrs;
};

const hrefs = [
  'https://example.test/reports/part-3).pdf',
  'https://example.test/reports/(черновик).pdf',
  'https://example.test/a(b)c(d',
  'https://example.test/x?q=((a)&b=)',
  'https://example.test/%D0%BF%D1%83%D1%82%D1%8C%20%D1%81%20%D0%BF%D1%80%D0%BE%D0%B1%D0%B5%D0%BB%D0%B0%D0%BC%D0%B8',
  'https://пример.test/путь/отчёт.pdf',
  'https://example.test/search?q=<склад>&page=2',
  'https://example.test/?a=1&amp;b=2&copy=3',
  'https://example.test/path*with_under~score[1]',
  'https://example.test/#раздел(1)',
  '#раздел-(итоги)<2>',
  '#a)b(c\'d"e',
  '/browse/SHIP-1?filter=(статус%20=%20открыта)',
  '/api/issues/SHIP-12/attachments/' + attachment + '?name=акт(1).pdf',
  'mailto:склад+приёмка@example.test?subject=Поставка(17)',
  'https://example.test/end)',
  'https://example.test/<',
  'https://example.test/trail\'',
];

describe('Markdown links survive export and parsing byte for byte', () => {
  test.each(hrefs)('%s', (raw) => {
    const href = safeHref(raw)!;
    expect(href).toBeTruthy();
    const original = linked(href);
    expect(checkDocument(original).ok).toBe(true);
    const markdown = documentToMarkdown(original);
    expect(markdownToDocument(markdown), markdown).toEqual(original);
  });

  test('every safe href in a random alphabet keeps its exact bytes', () => {
    let seed = 20261129;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const alphabet = ['(', ')', '<', '>', '&', 'amp;', '#', '"', "'", '*', '_', '[', ']', '|', '`', '~', '!', '%20', 'ж', 'a', '1', '/', '?', '=', ':'];
    let checked = 0;
    for (let round = 0; round < 600; round++) {
      let tail = '';
      for (let index = 0, length = 1 + Math.floor(next() * 14); index < length; index++) tail += alphabet[Math.floor(next() * alphabet.length)];
      for (const base of ['https://example.test/', '/browse/', '#']) {
        const href = safeHref(base + tail);
        if (!href) continue;
        checked++;
        const markdown = documentToMarkdown(linked(href));
        expect(hrefOf(markdownToDocument(markdown))?.href, markdown).toBe(href);
      }
    }
    expect(checked).toBeGreaterThan(1000);
  });

  test('link titles with quotes, backslashes, entities and line breaks are written and read back', () => {
    for (const title of ['Редакция от 12 мая', 'Он сказал "срочно" \\ и ушёл', 'Цена &amp; &copy; & (итог)', 'Первая строка\nвторая строка', '\'одинарные\'']) {
      const original = linked('https://example.test/help', title);
      const markdown = documentToMarkdown(original);
      expect(markdownToDocument(markdown), markdown).toEqual(original);
    }
    expect(documentToMarkdown(linked('https://example.test/help', 'Редакция от 12 мая')))
      .toBe('[Документ](https://example.test/help "Редакция от 12 мая") приложен к поставке');
  });

  test('attachment links and images keep their address through Markdown', () => {
    const url = '/api/issues/SHIP-12/attachments/' + attachment + '?name=акт(1).pdf&v=<2>';
    const context: RenderContext = {media: () => ({name: 'акт (1) [копия].pdf', url})};
    const inline = documentToMarkdown(doc({type: 'paragraph', content: [{type: 'mediaInline', attrs: {type: 'file', id: attachment}}]}), context);
    expect(hrefOf(markdownToDocument(inline))?.href, inline).toBe(safeHref(url));
    expect(plain(markdownToDocument(inline))).toBe('📎 акт (1) [копия].pdf');
    const image = documentToMarkdown(doc({type: 'mediaSingle', content: [{type: 'media', attrs: {type: 'file', id: attachment, alt: 'схема (зона Б)'}}]}), context);
    expect(markdownToDocument(image), image).toEqual(doc({type: 'mediaSingle', content: [{type: 'media', attrs: {type: 'file', id: attachment, alt: 'схема (зона Б)'}}]}));
  });
});

function plain(document: RichDocument) {
  return (document.content[0] as {content: {text?: string}[]}).content.map((node) => node.text ?? '').join('');
}
