import { describe, expect, test } from 'vitest';
import {
  checkDocument, documentLimits, documentReferences, documentPalette, documentToAdf, documentToHtml, documentToMarkdown, documentToText,
  richDocumentSchema, safeHref, type DocBlock, type DocInline, type RichDocument,
} from '../src/modules/document/schemas';

const member = '6f1c2b8e-3d4a-4b5c-9d6e-7f8091a2b3c4';
const image = '0b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b';
const doc = (...content: unknown[]) => ({type: 'doc', version: 1, content});
const p = (...content: unknown[]) => ({type: 'paragraph', content});
const text = (value: string, marks?: unknown[]) => marks ? {type: 'text', text: value, marks} : {type: 'text', text: value};
const link = (href: string, title?: string) => ({type: 'link', attrs: title === undefined ? {href} : {href, title}});
const linked = (href: string) => doc(p(text('ссылка', [link(href)])));

const context = {
  mentionName: (id: string) => id === member ? 'Соавтор' : undefined,
  media: (id: string) => id === image ? {url: '/api/issues/SHIP-1/attachments/' + id, name: 'схема.png', contentType: 'image/png'} : undefined,
};

const allowedTags = new Set([
  'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'hr', 'strong', 'em', 'u', 's',
  'sub', 'sup', 'a', 'span', 'div', 'table', 'tbody', 'tr', 'td', 'th', 'img', 'br', 'details', 'summary', 'time', 'figure',
]);
const allowedAttributes = new Set(['href', 'title', 'class', 'style', 'colspan', 'rowspan', 'src', 'alt', 'width', 'start', 'datetime', 'rel', 'target', 'data-state']);
function assertSafeHtml(html: string) {
  const tag = /<(\/?)([a-z0-9]+)((?:\s+[a-z-]+="[^"<>]*")*)\s*(\/?)>/gy;
  let index = 0;
  const tags: string[] = [];
  while (index < html.length) {
    const next = html.indexOf('<', index);
    if (next < 0) break;
    tag.lastIndex = next;
    const match = tag.exec(html);
    expect(match, 'unexpected markup at ' + html.slice(next, next + 60)).not.toBeNull();
    const [whole, , name, attributes] = match!;
    tags.push(whole!.replace(/="[^"]*"/g, '=""'));
    expect(allowedTags.has(name!), 'tag ' + name).toBe(true);
    for (const [, attribute, value] of attributes!.matchAll(/\s+([a-z-]+)="([^"]*)"/g)) {
      expect(allowedAttributes.has(attribute!), 'attribute ' + attribute).toBe(true);
      if (attribute === 'href') expect(value).toMatch(/^(https?:\/\/[^/]|mailto:|\/(?![/\\])|#)/);
      if (attribute === 'src') expect(value).toMatch(/^\/api\//);
      if (attribute === 'style') expect(value).toMatch(/^([a-z-]+:[#a-z0-9 .,%-]+;)*$/);
    }
    index = tag.lastIndex;
  }
  expect(tags.join('')).not.toMatch(/javascript:|vbscript:|data:|<script|<svg|<iframe|\son[a-z]+=/i);
}

type Vector = [name: string, input: unknown, outcome: 'reject' | 'safe'];
const vectors: Vector[] = [
  ['javascript: href', linked('javascript:alert(1)'), 'reject'],
  ['mixed case javascript: href', linked('JaVaScRiPt:alert(1)'), 'reject'],
  ['tab inside the scheme', linked('java\tscript:alert(1)'), 'reject'],
  ['newline inside the scheme', linked('java\nscript:alert(1)'), 'reject'],
  ['leading space before javascript:', linked(' javascript:alert(1)'), 'reject'],
  ['NUL before javascript:', linked('\u0000javascript:alert(1)'), 'reject'],
  ['HTML entity colon', linked('javascript&colon;alert(1)'), 'reject'],
  ['numeric entity scheme', linked('&#106;avascript:alert(1)'), 'reject'],
  ['data: HTML', linked('data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg=='), 'reject'],
  ['data: SVG', linked('data:image/svg+xml,<svg onload=alert(1)>'), 'reject'],
  ['vbscript:', linked('vbscript:msgbox(1)'), 'reject'],
  ['file:', linked('file:///etc/passwd'), 'reject'],
  ['protocol-relative URL', linked('//evil.example/x'), 'reject'],
  ['slash-backslash URL', linked('/\\evil.example'), 'reject'],
  ['UNC path', linked('\\\\evil.example\\share'), 'reject'],
  ['fullwidth javascript', linked('ｊａｖａｓｃｒｉｐｔ:alert(1)'), 'reject'],
  ['zero-width space in scheme', linked('javascript​:alert(1)'), 'reject'],
  ['bidi override in URL', linked('https://example.com/‮gpj.exe'), 'reject'],
  ['space in host', linked('https://broken.example host'), 'reject'],
  ['credentials in URL', linked('https://admin:secret@evil.example/'), 'reject'],
  ['quote breaking out of href', linked('https://example.com/"><script>alert(1)</script>'), 'safe'],
  ['mailto with markup in query', linked('mailto:ops@example.com?subject=<script>alert(1)</script>'), 'safe'],
  ['link title breaking the attribute', doc(p(text('x', [link('https://example.com', '" onmouseover="alert(1)')]))), 'safe'],
  ['script tag in text', doc(p(text('<script>alert(1)</script>'))), 'safe'],
  ['img onerror in text', doc(p(text('<img src=x onerror=alert(1)>'))), 'safe'],
  ['svg onload in text', doc(p(text('<svg/onload=alert(1)>'))), 'safe'],
  ['iframe in text', doc(p(text('"><iframe src=javascript:alert(1)>'))), 'safe'],
  ['RTL override in text', doc(p(text('отчёт‮gpj.exe'))), 'safe'],
  ['unknown html node', doc({type: 'html', value: '<script>alert(1)</script>'}), 'reject'],
  ['unknown script node', doc({type: 'script', text: 'alert(1)'}), 'reject'],
  ['style attribute on paragraph', doc({type: 'paragraph', attrs: {style: 'color:expression(alert(1))'}, content: [text('x')]}), 'reject'],
  ['CSS injection in text colour', doc(p(text('x', [{type: 'textColor', attrs: {color: 'red;background:url(javascript:alert(1))'}}]))), 'reject'],
  ['url() highlight', doc(p(text('x', [{type: 'backgroundColor', attrs: {color: 'url(x)'}}]))), 'reject'],
  ['expression() cell background', doc({type: 'table', content: [{type: 'tableRow', content: [
    {type: 'tableCell', attrs: {background: 'expression(alert(1))'}, content: [p(text('x'))]},
  ]}]}), 'reject'],
  ['markup as code language', doc({type: 'codeBlock', attrs: {language: '"><script>'}, content: [text('x')]}), 'reject'],
  ['closing code tag in code', doc({type: 'codeBlock', attrs: {language: 'javascript'}, content: [text('</code><script>alert(1)</script>')]}), 'safe'],
  ['markup as mention id', doc(p({type: 'mention', attrs: {id: '"><script>alert(1)</script>'}})), 'reject'],
  ['spoofed mention text', doc(p({type: 'mention', attrs: {id: member, text: '<script>@Администратор'}})), 'safe'],
  ['markup in emoji short name', doc(p({type: 'emoji', attrs: {shortName: ':<img src=x>:'}})), 'reject'],
  ['markup as emoji text', doc(p({type: 'emoji', attrs: {shortName: ':smile:', text: '<script>'}})), 'reject'],
  ['markup in status text', doc(p({type: 'status', attrs: {text: '<b onclick=alert(1)>x</b>', color: 'green'}})), 'safe'],
  ['attribute injection in status colour', doc(p({type: 'status', attrs: {text: 'Готово', color: 'red" onclick="x'}})), 'reject'],
  ['path traversal as media id', doc({type: 'mediaSingle', content: [{type: 'media', attrs: {type: 'file', id: '../../etc/passwd'}}]}), 'reject'],
  ['external media link', doc({type: 'mediaSingle', content: [{type: 'media', attrs: {type: 'link', id: image, url: 'javascript:alert(1)'}}]}), 'reject'],
  ['svg in media alt', doc({type: 'mediaSingle', content: [{type: 'media', attrs: {type: 'file', id: image, alt: '"><svg onload=alert(1)>'}}]}), 'safe'],
  ['markup in expand title', doc({type: 'expand', attrs: {title: '<script>alert(1)</script>'}, content: [p(text('x'))]}), 'safe'],
  ['link nested in link', doc(p(text('x', [link('https://a.example'), link('javascript:alert(1)')]))), 'reject'],
  ['code mark with strong', doc(p(text('x', [{type: 'code'}, {type: 'strong'}]))), 'reject'],
  ['repeated strong marks', doc(p(text('x', Array.from({length: 1000}, () => ({type: 'strong'}))))), 'reject'],
  ['__proto__ key on a node', JSON.parse('{"type":"doc","version":1,"content":[{"type":"paragraph","__proto__":{"polluted":true}}]}'), 'reject'],
  ['constructor key in attrs', doc({type: 'heading', attrs: {level: 2, constructor: 'x'}, content: [text('x')]}), 'reject'],
  ['marks on a mention', doc(p({type: 'mention', attrs: {id: member}, marks: [{type: 'strong'}]})), 'reject'],
  ['text on a paragraph', doc({type: 'paragraph', text: '<script>'}), 'reject'],
  ['nested document', doc(doc(p(text('x')))), 'reject'],
  ['dot segments escaping to another host', linked('/..//evil.example/x'), 'reject'],
  ['encoded dot segments escaping to another host', linked('/%2e%2e//evil.example/x'), 'reject'],
  ['newline in expand title', doc({type: 'expand', attrs: {title: 'x\n\n# Заголовок'}, content: [p(text('x'))]}), 'reject'],
  ['newline in media alt', doc({type: 'mediaSingle', content: [{type: 'media', attrs: {type: 'file', id: image, alt: 'x\n# H'}}]}), 'reject'],
  ['quote nested in quote', doc({type: 'blockquote', content: [{type: 'blockquote', content: [p(text('x'))]}]}), 'reject'],
  ['future schema version', {type: 'doc', version: 2, content: []}, 'reject'],
  ['array instead of document', [doc()], 'reject'],
  ['string content', {type: 'doc', version: 1, content: '<script>alert(1)</script>'}, 'reject'],
  ['heading level 7', doc({type: 'heading', attrs: {level: 7}, content: [text('x')]}), 'reject'],
  ['lone surrogate', doc(p(text('a\ud800b'))), 'reject'],
  ['NUL in text', doc(p(text('a\u0000b'))), 'reject'],
  ['table inside table', doc({type: 'table', content: [{type: 'tableRow', content: [{type: 'tableCell', content: [
    {type: 'expand', content: [{type: 'table', content: [{type: 'tableRow', content: [{type: 'tableCell', content: [p()]}]}]}]},
  ]}]}]}), 'reject'],
];

describe('document XSS vectors', () => {
  test('the suite covers at least forty vectors', () => expect(vectors.length).toBeGreaterThanOrEqual(40));
  test.each(vectors)('%s', (_name, input, outcome) => {
    const result = checkDocument(input);
    expect(result.ok).toBe(outcome === 'safe');
    if (!result.ok) return;
    assertSafeHtml(documentToHtml(result.document, context));
    assertSafeHtml(documentToHtml(result.document, {...context, mail: true}));
    expect(documentToMarkdown(result.document, context)).not.toMatch(/\]\((?!https?:|mailto:|\/(?![/\\])|#)/);
  });
});

describe('document limits', () => {
  test('one hundred thousand nested lists are rejected without exhausting the stack', () => {
    let node: unknown = p(text('дно'));
    for (let depth = 0; depth < 100000; depth++) node = {type: 'bulletList', content: [{type: 'listItem', content: [p(text('уровень')), node]}]};
    const result = checkDocument(doc(node));
    expect(result).toMatchObject({ok: false, problem: {code: 'DOCUMENT_TOO_DEEP'}});
  });
  test('a giant document is rejected by node count and by text length', () => {
    const paragraphs = Array.from({length: 30000}, (_, index) => p(text('Строка ' + index)));
    expect(checkDocument(doc(...paragraphs))).toMatchObject({ok: false, problem: {code: 'DOCUMENT_TOO_LARGE'}});
    expect(checkDocument(doc(p(text('я'.repeat(documentLimits.maxText + 1)))))).toMatchObject({ok: false, problem: {code: 'DOCUMENT_TOO_LARGE'}});
    expect(checkDocument(doc(p(text('я'.repeat(documentLimits.maxText)))))).toMatchObject({ok: true});
  });
  test('the zod schema reports problems as input issues with a path', () => {
    const result = richDocumentSchema.safeParse(doc(p(text('x', [link('javascript:alert(1)')]))));
    expect(result.success).toBe(false);
    expect(result.error!.issues[0]).toMatchObject({path: ['content', 0, 'content', 0, 'marks', 0, 'attrs', 'href']});
  });
});

describe('document normalisation', () => {
  test('merges equal text runs, orders marks, splits newlines and drops client mention names', () => {
    const result = checkDocument(doc(
      p(text('Срок ', [{type: 'em'}, {type: 'strong'}]), text('сегодня', [{type: 'strong'}, {type: 'em'}]), text('')),
      p(text('первая\r\nвторая')),
      p({type: 'mention', attrs: {id: member.toUpperCase(), text: '@Подделка'}}, text('x', [{type: 'textColor', attrs: {color: '#FF5630'}}])),
      {type: 'codeBlock', attrs: {language: null}, content: [text('a\n\tb')]},
    ));
    expect(result).toEqual({ok: true, document: {type: 'doc', version: 1, content: [
      {type: 'paragraph', content: [{type: 'text', text: 'Срок сегодня', marks: [{type: 'strong'}, {type: 'em'}]}]},
      {type: 'paragraph', content: [text('первая'), {type: 'hardBreak'}, text('вторая')]},
      {type: 'paragraph', content: [{type: 'mention', attrs: {id: member}}, text('x', [{type: 'textColor', attrs: {color: '#ff5630'}}])]},
      {type: 'codeBlock', content: [text('a\n\tb')]},
    ]}});
  });
  test('safe links keep http, https, mailto and in-app paths in normalised form', () => {
    expect(safeHref('https://пример.test/путь?q=1')).toBe('https://xn--e1afmkfd.test/%D0%BF%D1%83%D1%82%D1%8C?q=1');
    expect(safeHref('HTTP://Example.com')).toBe('http://example.com/');
    expect(safeHref('mailto:ops@example.com')).toBe('mailto:ops@example.com');
    expect(safeHref('/browse/SHIP-1')).toBe('/browse/SHIP-1');
    expect(safeHref('#comment-1')).toBe('#comment-1');
    expect(safeHref('ftp://example.com/file')).toBeNull();
    expect(safeHref('https://')).toBeNull();
    expect(safeHref('x'.repeat(2049))).toBeNull();
  });
});

const sample: RichDocument = {type: 'doc', version: 1, content: [
  {type: 'heading', attrs: {level: 2}, content: [text('План') as DocInline]},
  {type: 'paragraph', content: [
    text('Привет, ') as DocInline, {type: 'mention', attrs: {id: member}}, text(' — ') as DocInline,
    text('важно', [{type: 'strong'}]) as DocInline, text(', ') as DocInline,
    text('сайт', [link('https://example.com/путь')]) as DocInline, text('. Звёздочки *не* жирные_') as DocInline,
  ]},
  {type: 'bulletList', content: [
    {type: 'listItem', content: [{type: 'paragraph', content: [text('один') as DocInline]}]},
    {type: 'listItem', content: [{type: 'paragraph', content: [text('два') as DocInline]}]},
  ]},
  {type: 'taskList', content: [
    {type: 'taskItem', attrs: {localId: 'a1', state: 'TODO'}, content: [
      text('Проверить ') as DocInline, {type: 'mention', attrs: {id: member}}, text(' ') as DocInline,
      {type: 'date', attrs: {timestamp: String(Date.UTC(2026, 11, 1))}},
    ]},
    {type: 'taskItem', attrs: {localId: 'a2', state: 'DONE'}, content: [text('Готово') as DocInline]},
  ]},
  {type: 'codeBlock', attrs: {language: 'typescript'}, content: [{type: 'text', text: 'const a = 1 < 2;'}]},
  {type: 'panel', attrs: {panelType: 'warning'}, content: [{type: 'paragraph', content: [text('Осторожно') as DocInline]}]},
  {type: 'table', content: [
    {type: 'tableRow', content: [
      {type: 'tableHeader', content: [{type: 'paragraph', content: [text('Имя') as DocInline]}]},
      {type: 'tableHeader', content: [{type: 'paragraph', content: [text('Срок') as DocInline]}]},
    ]},
    {type: 'tableRow', content: [
      {type: 'tableCell', content: [{type: 'paragraph', content: [text('Анна | Б') as DocInline]}]},
      {type: 'tableCell', content: [{type: 'paragraph', content: [{type: 'status', attrs: {text: 'Завтра', color: 'blue'}}]}]},
    ]},
  ]},
  {type: 'mediaSingle', attrs: {layout: 'center', width: 50}, content: [{type: 'media', attrs: {type: 'file', id: image}}]},
] as DocBlock[]};

describe('document renderers', () => {
  test('plain text for search and mail', () => {
    expect(documentToText(sample, context)).toBe([
      'План',
      'Привет, @Соавтор — важно, сайт. Звёздочки *не* жирные_',
      '• один', '• два',
      '☐ Проверить @Соавтор 2026-12-01', '☑ Готово',
      'const a = 1 < 2;',
      'Осторожно',
      'Имя | Срок', 'Анна | Б | Завтра',
      'схема.png',
    ].join('\n'));
  });
  test('markdown keeps mention tokens and escapes text', () => {
    expect(documentToMarkdown(sample, {...context, language:'ru'})).toBe([
      '## План',
      '',
      'Привет, @[' + member + '] — **важно**, [сайт](https://example.com/%D0%BF%D1%83%D1%82%D1%8C). Звёздочки \\*не\\* жирные\\_',
      '',
      '- один',
      '- два',
      '',
      '- [ ] Проверить @[' + member + '] 2026-12-01',
      '- [x] Готово',
      '',
      '```typescript',
      'const a = 1 < 2;',
      '```',
      '',
      '> **Внимание:** Осторожно',
      '',
      '| Имя | Срок |',
      '| --- | --- |',
      '| Анна \\| Б | `Завтра` |',
      '',
      '![схема.png](/api/issues/SHIP-1/attachments/' + image + ')',
    ].join('\n'));
  });
  test('HTML escapes content and renders every block', () => {
    const html = documentToHtml(sample, context);
    assertSafeHtml(html);
    expect(html).toContain('<h2>План</h2>');
    expect(html).toContain('<span class="doc-mention">@Соавтор</span>');
    expect(html).toContain('<a href="https://example.com/%D0%BF%D1%83%D1%82%D1%8C" rel="noopener noreferrer nofollow" target="_blank">сайт</a>');
    expect(html).toContain('<pre class="doc-code"><code class="language-typescript">const a = 1 &lt; 2;</code></pre>');
    expect(html).toContain('<div class="doc-panel doc-panel-warning">');
    expect(html).toContain('<li class="doc-task" data-state="DONE">');
    expect(html).toContain('<time datetime="2026-12-01">2026-12-01</time>');
    expect(html).toContain('<img src="/api/issues/SHIP-1/attachments/' + image + '" alt="схема.png" width="50%">');
    const unavailable = documentToHtml(sample, {});
    expect(unavailable).toContain('<span class="doc-mention">@…</span>');
    expect(unavailable).not.toContain('<img');
  });
  test('mail HTML carries inline styles that survive without a stylesheet', () => {
    const html = documentToHtml(sample, {...context, mail: true});
    assertSafeHtml(html);
    expect(html).toMatch(/<div class="doc-panel doc-panel-warning" style="[^"]*background:#fffae6;/);
  });
  test('references list mentions, media and checklist items once', () => {
    expect(documentReferences(sample)).toEqual({
      mentionIds: [member], teamIds: [], mediaIds: [image],
      tasks: [
        {localId: 'a1', state: 'TODO', text: 'Проверить @… 2026-12-01', assigneeIds: [member], dueDate: '2026-12-01'},
        {localId: 'a2', state: 'DONE', text: 'Готово', assigneeIds: [], dueDate: null},
      ],
    });
  });
});

test('saved literal colors and current editor colors survive reading and HTML rendering', () => {
  const colors = [
    {text: '#0747a6', highlight: '#eae6ff', cell: '#fff0b3'},
    {text: '#145b49', highlight: '#e0f2e7', cell: '#e9eff1'},
  ];
  for (const color of colors) {
    const input = doc({type: 'table', content: [{type: 'tableRow', content: [
      {type: 'tableCell', attrs: {background: color.cell}, content: [p(text('Проверено', [
        {type: 'textColor', attrs: {color: color.text}}, {type: 'backgroundColor', attrs: {color: color.highlight}},
      ]))]},
    ]}]});
    const result = checkDocument(input);
    expect(result).toEqual({ok: true, document: input});
    if (!result.ok) continue;
    const html = documentToHtml(result.document, {mail: true});
    expect(html).toContain('style="color:' + color.text + ';"');
    expect(html).toContain('style="background-color:' + color.highlight + ';"');
    expect(html).toContain('background-color:' + color.cell + ';"');
  }
});


test('saved panels and badges keep their tones while new nodes use the editor palette', () => {
  const panel = (palette?: typeof documentPalette) => ({type: 'panel', attrs: {panelType: 'info', ...(palette && {palette})},
    content: [p({type: 'status', attrs: {text: 'Сверено', color: 'blue', ...(palette && {palette})}})]});
  const legacy = richDocumentSchema.parse(doc(panel()));
  const current = richDocumentSchema.parse(doc(panel(documentPalette)));
  expect(documentToAdf(legacy)).toBe(legacy);
  expect(documentToAdf(current)).toEqual(legacy);
  expect(current).toEqual(doc(panel(documentPalette)));
  expect(documentToHtml(legacy, {mail: true})).toContain('background:#deebff;');
  expect(documentToHtml(current, {mail: true})).toContain('background:#e5f1f5;');
  expect(documentToHtml(current, {mail: true})).toContain('background:#e4f0f8;color:#275775;');
});
